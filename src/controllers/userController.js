const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const {
  hashPassword,
  comparePassword,
  calculateCurrentGrade,
  validateUserInput
} = require('../utils/authUtils');
const {
  createUser,
  updateUser,
  getUserById,
  createNotification
} = require('../utils/dataUtils');
const {
  isQQRegistered,
  isUsernameExists,
  userExists,
  isUserActive,
  isValidUsername,
  isValidSchoolName,
  isValidClassName,
  isValidSignature,
  isAdminUser,
  generateErrorResponse,
  generateSuccessResponse
} = require('../utils/validationUtils');
const { sendVerificationEmail, verifyCode, sendNewDeviceLoginEmail } = require('../utils/emailUtils');
const { parseUserAgent } = require('../utils/userAgent');
const { userCache, notificationCache, captchaCache, qqCache } = require('../utils/redisUtils');
const qqOAuth = require('../utils/qqOAuth');
const logger = require('../utils/logger');
const { sanitizeHtml } = require('../utils/sanitize');
const User = require('../models/User');

// 公共邮箱验证正则
const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 统一密码策略入口：以管理员面板配置的 security.password* 为准。
// 此前 getDynamicPasswordPolicy() 全仓无调用点，注册/改密/重置实际只校验硬编码的 6 位长度。
function getPasswordPolicyError(password) {
  try {
    const { getDynamicPasswordPolicy } = require('../config/security');
    const policy = getDynamicPasswordPolicy();
    // bcrypt 只使用前 72 字节：超长密码会被静默截断，两个不同长密码可能等价
    if (Buffer.byteLength(String(password), 'utf8') > 72) {
      return '密码过长：bcrypt 只使用前 72 字节，请缩短到 72 字节以内';
    }
    if (policy.pattern.test(String(password))) return null;
    const requirements = [`至少 ${policy.minLength} 位`];
    if (policy.requireUppercase) requirements.push('含大写字母');
    if (policy.requireLowercase) requirements.push('含小写字母');
    if (policy.requireNumber) requirements.push('含数字');
    if (policy.requireSpecial) requirements.push('含特殊字符');
    return `密码不符合安全策略：${requirements.join('、')}`;
  } catch (policyError) {
    console.error('读取密码策略失败，回退到默认长度校验:', policyError.message);
    return String(password).length >= 6 ? null : '密码至少6个字符';
  }
}

// 删除被替换/移除的本地头像文件（只处理 /images/avatars/ 下的 basename，防路径穿越）
function removeOldAvatarFile(avatarUrl) {
  try {
    if (!avatarUrl || !String(avatarUrl).startsWith('/images/avatars/')) return;
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '../../public/images/avatars');
    const target = path.join(dir, path.basename(avatarUrl));
    if (path.dirname(target) !== dir) return;
    fs.promises.unlink(target).catch(() => {});
  } catch (_) {
    // 清理旧头像失败不影响主流程
  }
}

const userController = {
  // 生成图形验证码
  async getCaptcha(req, res) {
    try {
      // 生成随机 4 位数字（用 CSPRNG：Math.random 不适合安全场景）
      const code = String(crypto.randomInt(1000, 10000));
      const captchaId = uuidv4();

      // 存储到 Redis（5分钟过期，验证后立即失效）
      await captchaCache.set(captchaId, code);

      // 生成 SVG 图片
      const svg = generateCaptchaSvg(code);

      // 以图片形式返回（避免 JSON 中的文本可被脚本解析）
      res.setHeader('X-Captcha-Id', captchaId);
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.send(svg);
    } catch (error) {
      logger.logError('生成验证码失败', { error: error.message });
      res.status(500).json(generateErrorResponse('生成验证码失败', 500));
    }
  },

  // 验证图形验证码（内部辅助方法）
  async _verifyCaptcha(captchaId, captchaCode) {
    if (!captchaId || !captchaCode) {
      return { valid: false, message: '请输入图形验证码' };
    }
    return await captchaCache.verify(captchaId, captchaCode);
  },

  // 发送验证码
  async sendVerificationCode(req, res) {
    try {
      const { email, captchaId, captchaCode } = req.body;

      if (!email) {
        return res.status(400).json(generateErrorResponse('邮箱不能为空'));
      }

      // 验证邮箱格式
      if (!emailRegex.test(email)) {
        return res.status(400).json(generateErrorResponse('请输入有效的邮箱地址'));
      }

      // 验证图形验证码（防止匿名滥用邮件发送）
      const captchaResult = await userController._verifyCaptcha(captchaId, captchaCode);
      if (!captchaResult.valid) {
        return res.status(400).json(generateErrorResponse(captchaResult.message));
      }

      // 发送验证码邮件
      await sendVerificationEmail(email);

      res.json(generateSuccessResponse({}, '验证码已发送到您的邮箱'));
    } catch (error) {
      logger.logError('发送验证码失败', { error: error.message, email: req.body.email });
      res.status(500).json(generateErrorResponse(error.message || '发送验证码失败', 500));
    }
  },

  // 发送登录验证码
  async sendLoginVerificationCode(req, res) {
    try {
      const { email, captchaId, captchaCode } = req.body;

      if (!email) {
        return res.status(400).json(generateErrorResponse('邮箱不能为空'));
      }

      // 验证邮箱格式
      if (!emailRegex.test(email)) {
        return res.status(400).json(generateErrorResponse('请输入有效的邮箱地址'));
      }

      // 验证图形验证码
      const captchaResult = await userController._verifyCaptcha(captchaId, captchaCode);
      if (!captchaResult.valid) {
        return res.status(400).json(generateErrorResponse(captchaResult.message));
      }

      // 发送验证码邮件（登录场景）
      await sendVerificationEmail(email, 'login');

      res.json(generateSuccessResponse({}, '验证码已发送到您的邮箱'));
    } catch (error) {
      logger.logError('发送登录验证码失败', { error: error.message, email: req.body.email });
      res.status(500).json(generateErrorResponse(error.message || '发送验证码失败', 500));
    }
  },

  // 发送密码修改验证码（需要验证当前密码）
  async sendPasswordChangeCode(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { currentPassword } = req.body;

      if (!currentPassword) {
        return res.status(400).json(generateErrorResponse('请输入当前密码'));
      }

      // 获取用户信息
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证当前密码
      const isPasswordValid = await comparePassword(currentPassword, user.password);
      if (!isPasswordValid) {
        logger.logSecurityEvent('密码修改验证码发送失败：密码错误', { userId, ip: req.ip });
        return res.status(401).json(generateErrorResponse('当前密码错误'));
      }

      // 发送验证码到用户邮箱（密码修改场景）
      await sendVerificationEmail(user.email, 'password');

      logger.logUserAction('发送密码修改验证码', userId, user.username, { ip: req.ip });

      res.json(generateSuccessResponse({ email: user.email }, '验证码已发送到您的邮箱'));
    } catch (error) {
      logger.logError('发送密码修改验证码失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse(error.message || '发送验证码失败', 500));
    }
  },

  // 验证密码修改验证码
  async verifyPasswordChangeCode(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { verificationCode } = req.body;

      if (!verificationCode) {
        return res.status(400).json(generateErrorResponse('验证码不能为空'));
      }

      // 获取用户信息
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证验证码（peek：只校验不消费）。
      // 原实现校验成功即删码，导致后续 changePassword 再校验同一个码必然失败，
      // 前端「先验证、再改密」的两步流程 100% 卡死。真正的消费发生在 changePassword 里。
      const codeVerification = await verifyCode(user.email, verificationCode, 'password', false);
      if (!codeVerification.valid) {
        logger.logSecurityEvent('密码修改验证码验证失败', { userId, ip: req.ip });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      logger.logUserAction('密码修改验证码验证成功', userId, user.username, { ip: req.ip });

      res.json(generateSuccessResponse({}, '验证码验证成功'));
    } catch (error) {
      logger.logError('验证密码修改验证码失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 修改密码（验证验证码后）
  async changePassword(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { currentPassword, newPassword, verificationCode } = req.body;

      if (!currentPassword) {
        return res.status(400).json(generateErrorResponse('请输入当前密码'));
      }

      if (!newPassword) {
        return res.status(400).json(generateErrorResponse('请输入新密码'));
      }

      const passwordPolicyError = getPasswordPolicyError(newPassword);
      if (passwordPolicyError) {
        return res.status(400).json(generateErrorResponse(passwordPolicyError));
      }

      if (!verificationCode) {
        return res.status(400).json(generateErrorResponse('请输入验证码'));
      }

      // 获取用户信息
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证当前密码
      const isPasswordValid = await comparePassword(currentPassword, user.password);
      if (!isPasswordValid) {
        logger.logSecurityEvent('密码修改失败：密码错误', { userId, ip: req.ip });
        return res.status(401).json(generateErrorResponse('当前密码错误'));
      }

      // 验证验证码
      const codeVerification = await verifyCode(user.email, verificationCode, 'password');
      if (!codeVerification.valid) {
        logger.logSecurityEvent('密码修改失败：验证码错误', { userId, ip: req.ip });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      // 加密新密码
      const hashedPassword = await hashPassword(newPassword);

      // 更新密码（passwordChangedAt 使所有旧 token 立即失效）
      await updateUser(userId, { password: hashedPassword, passwordChangedAt: new Date() });

      // 使当前 JWT 令牌失效（安全：防止密码修改后旧令牌仍可用）
      const { invalidateToken, clearAuthCookies } = require('../middleware/jwtAuth');
      if (req.token) {
        await invalidateToken(req.token);
      }
      // 同时清掉 HttpOnly Cookie（改密后浏览器端会话必须重新建立）
      clearAuthCookies(res);

      logger.logUserAction('密码修改成功', userId, user.username, { ip: req.ip });

      res.json(generateSuccessResponse({}, '密码修改成功'));
    } catch (error) {
      logger.logError('修改密码失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 忘记密码：发送重置验证码（未登录，校验 QQ+邮箱匹配 + 图形验证码防滥用）
  async forgotPasswordSendCode(req, res) {
    try {
      const { qq, email, captchaId, captchaCode } = req.body;

      if (!qq) {
        return res.status(400).json(generateErrorResponse('QQ号不能为空'));
      }

      if (!email) {
        return res.status(400).json(generateErrorResponse('邮箱不能为空'));
      }

      if (!emailRegex.test(email)) {
        return res.status(400).json(generateErrorResponse('请输入有效的邮箱地址'));
      }

      // 图形验证码（一次性消费，防止匿名滥用邮件发送）
      const captchaResult = await userController._verifyCaptcha(captchaId, captchaCode);
      if (!captchaResult.valid) {
        return res.status(400).json(generateErrorResponse(captchaResult.message));
      }

      // 校验账号存在且 QQ 与邮箱匹配（统一错误文案，防止账号枚举）
      const user = await User.findOne({ qq });
      if (!user || user.email.toLowerCase() !== email.toLowerCase()) {
        logger.logSecurityEvent('找回密码：账号信息不匹配', { qq, email, ip: req.ip });
        return res.status(400).json(generateErrorResponse('账号信息校验失败，请确认QQ号与邮箱正确'));
      }

      // 发送重置验证码（password 场景，与修改密码共用）
      await sendVerificationEmail(user.email, 'password');

      logger.logSecurityEvent('找回密码：重置验证码已发送', { userId: user.id, qq, ip: req.ip });

      res.json(generateSuccessResponse({}, '验证码已发送到您的邮箱，请查收'));
    } catch (error) {
      logger.logError('发送找回密码验证码失败', { error: error.message, qq: req.body.qq });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 忘记密码：重置密码（未登录，验证邮箱验证码后设置新密码）
  async forgotPasswordReset(req, res) {
    try {
      const { qq, email, verificationCode, newPassword } = req.body;

      if (!qq) {
        return res.status(400).json(generateErrorResponse('QQ号不能为空'));
      }

      if (!email) {
        return res.status(400).json(generateErrorResponse('邮箱不能为空'));
      }

      if (!verificationCode) {
        return res.status(400).json(generateErrorResponse('请输入邮箱验证码'));
      }

      if (!newPassword) {
        return res.status(400).json(generateErrorResponse('请输入新密码'));
      }

      const passwordPolicyError = getPasswordPolicyError(newPassword);
      if (passwordPolicyError) {
        return res.status(400).json(generateErrorResponse(passwordPolicyError));
      }

      if (newPassword.length > 64) {
        return res.status(400).json(generateErrorResponse('密码过长，最多64个字符'));
      }

      // 校验账号存在且 QQ 与邮箱匹配
      const user = await User.findOne({ qq });
      if (!user || user.email.toLowerCase() !== email.toLowerCase()) {
        logger.logSecurityEvent('找回密码重置失败：账号信息不匹配', { qq, ip: req.ip });
        return res.status(400).json(generateErrorResponse('账号信息校验失败，请确认QQ号与邮箱正确'));
      }

      // 校验邮箱验证码（password 场景）
      const codeVerification = await verifyCode(user.email, verificationCode, 'password');
      if (!codeVerification.valid) {
        logger.logSecurityEvent('找回密码重置失败：验证码错误', { userId: user.id, qq, ip: req.ip });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      // 加密并更新密码（passwordChangedAt 使该用户所有旧 token 立即失效）
      const hashedPassword = await hashPassword(newPassword);
      await updateUser(user.id, { password: hashedPassword, passwordChangedAt: new Date() });

      logger.logSecurityEvent('找回密码：密码已重置', { userId: user.id, qq, ip: req.ip });

      res.json(generateSuccessResponse({}, '密码重置成功，请使用新密码登录'));
    } catch (error) {
      logger.logError('找回密码重置失败', { error: error.message, qq: req.body.qq });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 用户注册
  async register(req, res) {
    try {
      const { qq, username, password, email, verificationCode, school, enrollmentYear, className, birthday, gender, profileExtra } = req.body;

      // 论坛类型：校园类型沿用 school/enrollmentYear/className 字段；
      // 其他类型（tech/community）使用 profileExtra 动态字段，不要求学校信息。
      const { readConfig } = require('../utils/configUtils');
      const { isValidForumType, validateProfileExtra } = require('../config/forumTypes');
      const cfgForumType = readConfig().forum?.type;
      const forumType = isValidForumType(cfgForumType) ? cfgForumType : 'campus';
      const isCampusForum = forumType === 'campus';

      // 注：图形验证码已在发送邮箱验证码时校验过（一次性消费），
      // 此处不再重复校验，否则注册提交必然报"验证码已过期"

      // 校验当前论坛类型的扩展资料（非校园类型）
      let sanitizedProfileExtra = {};
      if (!isCampusForum) {
        const extraCheck = validateProfileExtra(forumType, profileExtra);
        if (!extraCheck.ok) {
          return res.status(400).json(generateErrorResponse(extraCheck.errors[0]));
        }
        sanitizedProfileExtra = extraCheck.sanitized;
      }

      // 验证输入（校园类型才要求学校/入学年份/班级）
      const validationErrors = validateUserInput(req.body, isCampusForum);
      if (validationErrors.length > 0) {
        logger.logWarn('用户注册失败：验证错误', { qq, username, errors: validationErrors });
        return res.status(400).json(generateErrorResponse(validationErrors[0]));
      }

      // 管理员配置的密码策略必须真正生效（此前该函数从未被调用）
      const passwordPolicyError = getPasswordPolicyError(password);
      if (passwordPolicyError) {
        return res.status(400).json(generateErrorResponse(passwordPolicyError));
      }

      // 字符集强校验（服务端最后一道防线：防止把 HTML/脚本片段存进资料字段）
      if (!isValidUsername(username)) {
        return res.status(400).json(generateErrorResponse('用户名格式不正确：2-20位中文、字母、数字或下划线'));
      }
      if (isCampusForum) {
        if (!isValidSchoolName(school)) {
          return res.status(400).json(generateErrorResponse('学校名称格式不正确：2-50个字符，不能包含 < > " \' ` \\ 等特殊字符'));
        }
        if (!isValidClassName(className)) {
          return res.status(400).json(generateErrorResponse('班级格式不正确：1-30个字符，不能包含 < > " \' ` \\ 等特殊字符'));
        }
      }

      // 性别枚举校验（防止非法值直撞 Mongoose 枚举约束，最终返回 500）
      if (gender && !['male', 'female', 'other'].includes(gender)) {
        return res.status(400).json(generateErrorResponse('性别取值不正确'));
      }

      // 验证邮箱
      if (!email) {
        return res.status(400).json(generateErrorResponse('邮箱不能为空'));
      }

      if (!emailRegex.test(email)) {
        return res.status(400).json(generateErrorResponse('请输入有效的邮箱地址'));
      }

      // 验证验证码
      if (!verificationCode) {
        return res.status(400).json(generateErrorResponse('验证码不能为空'));
      }

      // 验证验证码是否正确（使用原始邮箱验证，绑定 register 场景）
      const codeVerification = await verifyCode(email, verificationCode, 'register');
      if (!codeVerification.valid) {
        logger.logWarn('用户注册失败：验证码验证失败', { email, code: verificationCode });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      // 检查QQ是否已注册
      if (await isQQRegistered(qq)) {
        logger.logWarn('用户注册失败：QQ已注册', { qq });
        return res.status(400).json(generateErrorResponse('该QQ号已注册'));
      }

      // 检查用户名是否已存在
      if (await isUsernameExists(username)) {
        logger.logWarn('用户注册失败：用户名已存在', { username });
        return res.status(400).json(generateErrorResponse('用户名已存在'));
      }

      // 检查邮箱是否已被注册（不区分大小写）
      const { isEmailRegistered } = require('../utils/dataUtils');
      if (await isEmailRegistered(email)) {
        logger.logWarn('用户注册失败：邮箱已注册', { email });
        return res.status(400).json(generateErrorResponse('该邮箱已注册'));
      }

      // 加密密码
      const hashedPassword = await hashPassword(password);

      // 入学年份缺省/非法时默认当前年份（客户端只需传班级，年级由服务端按入学时间计算）
      const year = isCampusForum
        ? (enrollmentYear ? (parseInt(enrollmentYear, 10) || new Date().getFullYear()) : new Date().getFullYear())
        : 0;

      // 计算当前年级（仅校园类型）
      const currentGrade = isCampusForum ? calculateCurrentGrade(year) : '';

      const newUser = {
        id: uuidv4(),
        qq,
        username,
        email: email.toLowerCase(), // 统一转为小写存储
        password: hashedPassword,
        passwordChangedAt: new Date(), // 密码变更基准：注册时初始化为当前时间
        school: isCampusForum ? school : '',
        enrollmentYear: year,
        className: isCampusForum ? className : '',
        grade: currentGrade,
        profileExtra: isCampusForum ? {} : sanitizedProfileExtra,
        birthday: birthday || null,
        gender: gender || '',
        createdAt: new Date().toISOString(),
        lastLogin: null,
        postCount: 0,
        commentCount: 0,
        isActive: true,
        settings: {
          theme: 'light',
        }
      };
      
      await createUser(newUser);

      // 记录用户注册日志
      logger.logUserAction('用户注册', newUser.id, newUser.username, {
        qq: newUser.qq,
        school: newUser.school,
        grade: newUser.grade,
        className: newUser.className
      });

      // 生成登录 Token
      const { generateAccessToken, generateRefreshToken, setAuthCookies, isApiClient } = require('../middleware/jwtAuth');
      const accessToken = generateAccessToken(newUser.id);
      const refreshToken = generateRefreshToken(newUser.id);

      // 同时下发 HttpOnly Cookie（浏览器端不再把令牌写进 localStorage）
      setAuthCookies(req, res, { accessToken, refreshToken });

      // 返回用户信息（不包含密码）和 Token
      const { password: _, ...safeUser } = newUser;

      res.status(201).json(generateSuccessResponse({ 
        user: safeUser,
        // 令牌仅返回给原生客户端（安卓 App）；浏览器侧只走 HttpOnly Cookie
        ...(isApiClient(req) ? { accessToken, refreshToken } : {})
      }, '注册成功'));
    } catch (error) {
      // 唯一索引冲突（并发注册同名/同QQ/同邮箱）：由数据库兜底，转成可读的 400
      if (error.code === 11000) {
        logger.logWarn('注册失败：唯一字段冲突', { keyValue: error.keyValue, qq: req.body?.qq });
        return res.status(400).json(generateErrorResponse('用户名、QQ号或邮箱已被占用'));
      }
      logger.logError('注册失败', { error: error.message, body: req.body });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 用户登录（安全增强版）
  async login(req, res) {
    try {
      const { email, qq, password, verificationCode } = req.body;

      // 获取客户端 IP
      const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 
                       req.headers['x-real-ip'] || 
                       req.connection?.remoteAddress || 
                       req.socket?.remoteAddress ||
                       req.ip;

      // 导入 JWT 认证工具
      const { 
        generateAccessToken, 
        generateRefreshToken, 
        generateAdminToken,
        recordLoginAttempt, 
        checkLoginLocked 
      } = require('../middleware/jwtAuth');

      // 验证邮箱
      if (!email) {
        logger.logWarn('登录失败：邮箱为空', { ip: clientIp });
        return res.status(400).json(generateErrorResponse('邮箱不能为空'));
      }

      if (!emailRegex.test(email)) {
        return res.status(400).json(generateErrorResponse('请输入有效的邮箱地址'));
      }

      if (!qq) {
        logger.logWarn('登录失败：QQ号为空', { ip: clientIp });
        return res.status(400).json(generateErrorResponse('QQ号不能为空'));
      }

      if (!password) {
        logger.logWarn('登录失败：密码为空', { qq, ip: clientIp });
        return res.status(400).json(generateErrorResponse('密码不能为空'));
      }

      // 注：图形验证码已在发送登录验证码时校验过（一次性消费），此处不再重复校验

      // 验证验证码
      if (!verificationCode) {
        return res.status(400).json(generateErrorResponse('验证码不能为空'));
      }

      // 检查登录是否被锁定
      const lockStatus = await checkLoginLocked(qq);
      if (lockStatus.locked) {
        const remainingMinutes = Math.ceil(lockStatus.lockTimeRemaining / 60000);
        logger.logSecurityEvent('登录被拒绝：账户锁定', { qq, ip: clientIp, remainingMinutes });
        return res.status(429).json(generateErrorResponse(
          `账户已锁定，请 ${remainingMinutes} 分钟后再试`
        ));
      }

      // 验证验证码是否正确（绑定 login 场景）
      const codeVerification = await verifyCode(email, verificationCode, 'login');
      if (!codeVerification.valid) {
        logger.logSecurityEvent('登录失败：验证码验证失败', { email, ip: clientIp });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      // 直接查询用户（避免全量查询）
      const user = await User.findOne({ qq });

      if (!user) {
        // 记录登录失败
        await recordLoginAttempt(qq, false, clientIp);
        logger.logSecurityEvent('登录失败：用户不存在', { qq, ip: clientIp });
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证邮箱是否匹配
      if (user.email.toLowerCase() !== email.toLowerCase()) {
        await recordLoginAttempt(qq, false, clientIp);
        logger.logSecurityEvent('登录失败：邮箱与QQ不匹配', { qq, email, ip: clientIp });
        return res.status(400).json(generateErrorResponse('邮箱与QQ号不匹配'));
      }

      // 验证密码
      const isPasswordValid = await comparePassword(password, user.password);
      if (!isPasswordValid) {
        // 记录登录失败
        const attemptResult = await recordLoginAttempt(qq, false, clientIp);
        
        logger.logSecurityEvent('登录失败：密码错误', {
          userId: user.id,
          username: user.username,
          qq: user.qq,
          ip: clientIp,
          attempts: attemptResult.attempts,
          remaining: attemptResult.remaining
        });

        const message = attemptResult.remaining 
          ? `密码错误，还剩 ${attemptResult.remaining} 次尝试机会`
          : '密码错误';
        
        return res.status(401).json(generateErrorResponse(message));
      }

      // 登录成功，清除失败记录
      await recordLoginAttempt(qq, true, clientIp);

      // 封禁检查：仅允许活跃封禁记录拦截；记录已过期/解封时自动恢复账号
      const BannedUser = require('../models/BannedUser');
      const activeBan = await BannedUser.isUserBanned(user.id);
      if (activeBan) {
        logger.logSecurityEvent('封禁用户尝试登录被拒绝', { userId: user.id, qq, ip: clientIp });
        return res.status(403).json(generateErrorResponse('该账号已被封禁，无法登录'));
      }
      if (user.isActive === false) {
        // User.isActive 仍为 false 但无活跃封禁记录 → 封禁已到期/已解封，自动恢复
        await updateUser(user.id, { isActive: true });
        user.isActive = true;
        logger.logInfo('登录时自动恢复已过封禁期的账号', { userId: user.id, qq });
      }

      // 检查是否是管理员（role 优先，其次 UUID 白名单；不再使用可被改绑的 qq 判据）
      const isAdmin = isAdminUser(user);

      // 生成 JWT Token
      const accessToken = generateAccessToken(user.id, {
        username: user.username,
        qq: user.qq
      });
      const refreshToken = generateRefreshToken(user.id);

      // 管理员额外生成管理员 Token
      let adminToken = null;
      if (isAdmin) {
        adminToken = generateAdminToken(user.id, {
          username: user.username,
          qq: user.qq
        });
      }

      // 新设备登录检测（记录最近 10 个登录设备，用于安全提示）
      const uaInfo = parseUserAgent(req.headers['user-agent']);
      const isMobile = /移动/.test(uaInfo.device);
      const deviceFingerprint = [uaInfo.source, uaInfo.browser, uaInfo.os, isMobile ? 'mobile' : 'desktop'].join('|');
      const nowIso = new Date().toISOString();
      let loginDevices = user.loginDevices || [];
      const existingDevice = loginDevices.find(d => d && d.fingerprint === deviceFingerprint);
      const isNewDevice = !existingDevice;

      const deviceRecord = {
        fingerprint: deviceFingerprint,
        source: uaInfo.source,
        browser: uaInfo.browser,
        os: uaInfo.os,
        device: uaInfo.device,
        ip: clientIp,
        lastLoginAt: nowIso,
        count: (existingDevice ? existingDevice.count || 0 : 0) + 1
      };
      loginDevices = loginDevices.filter(d => d && d.fingerprint !== deviceFingerprint);
      loginDevices.unshift(deviceRecord);
      loginDevices = loginDevices.slice(0, 10);

      // 更新用户最后登录时间、年级和设备列表
      const currentGrade = calculateCurrentGrade(user.enrollmentYear);
      await updateUser(user.id, {
        lastLogin: nowIso,
        grade: currentGrade,
        loginDevices
      });

      // 新设备登录：站内消息提示（消息列表可见）+ 异步发送安全提醒邮件
      if (isNewDevice) {
        const deviceNotice = `检测到新设备登录：${uaInfo.device || '未知设备'}\n`
          + `系统：${uaInfo.os || '未知'}\n`
          + `IP：${clientIp}\n`
          + `时间：${new Date().toLocaleString('zh-CN', { hour12: false })}\n\n`
          + '如非本人操作，请尽快修改密码保护账号安全';
        try {
          await createNotification({
            id: uuidv4(),
            userId: user.id,
            target: 'user',
            type: 'system',
            systemType: 'new_device',
            title: '新设备登录提醒',
            message: deviceNotice,
            timestamp: nowIso,
            read: false
          });
        } catch (noticeError) {
          logger.logError('创建新设备登录通知失败', { error: noticeError.message, userId: user.id });
        }
        // 占位邮箱（QQ快捷注册用户未绑定真实邮箱）不发送邮件，避免退信打扰发件人
        if (user.email && !user.email.endsWith('@qq-oauth.local')) {
          sendNewDeviceLoginEmail(user.email, {
            device: uaInfo.device,
            os: uaInfo.os,
            ip: clientIp,
            time: new Date().toLocaleString('zh-CN', { hour12: false })
          });
        }
      }

      user.lastLogin = nowIso;
      user.grade = currentGrade;
      user.loginDevices = loginDevices;

      // 记录用户登录日志
      logger.logUserAction('用户登录', user.id, user.username, {
        isAdmin: isAdmin,
        ip: clientIp
      });

      // 记录安全事件
      logger.logSecurityEvent('login_success', {
        userId: user.id,
        username: user.username,
        qq: user.qq,
        isAdmin: isAdmin,
        ip: clientIp
      });

      // 返回用户信息（不包含密码和MongoDB特有字段）
      // 注意：必须先 toObject() 将 Mongoose 文档转为普通对象，否则展开运算符无法枚举 Schema 字段
      const { password: _, _id, __v, ...safeUser } = user.toObject();

      // 缓存用户信息到Redis
      await userCache.set(user.id, safeUser);

      // 构建响应数据
      const responseData = {
        user: safeUser,
        isAdmin: isAdmin,
        // 新设备登录检测结果（前端用于安全提示）
        isNewDevice: isNewDevice,
        device: isNewDevice ? {
          source: uaInfo.source,
          browser: uaInfo.browser,
          os: uaInfo.os,
          device: uaInfo.device,
          ip: clientIp,
          time: nowIso
        } : null
      };

      // 下发 HttpOnly Cookie：access/refresh（管理员再加 admin）
      const { setAuthCookies, isApiClient } = require('../middleware/jwtAuth');
      setAuthCookies(req, res, { accessToken, refreshToken, adminToken });

      // 令牌仅返回给原生客户端（安卓 App）；浏览器侧只走 HttpOnly Cookie
      if (isApiClient(req)) {
        responseData.token = accessToken;
        responseData.refreshToken = refreshToken;
        if (isAdmin) responseData.adminToken = adminToken;
      }

      res.json(generateSuccessResponse(responseData, isAdmin ? '管理员登录成功' : '登录成功'));
    } catch (error) {
      logger.logError('登录失败', { error: error.message, qq: req.body.qq });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 获取用户个人资料
  async getUserProfile(req, res) {
    try {
      const userId = req.params.id;
      // viewerId 来自已认证 JWT，防止客户端伪造
      const viewerId = req.user.id;
      const { getPostsByUserId } = require('../utils/dataUtils');
      const Follow = require('../models/Follow');
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      // 判断查看者与用户的关系
      const isSelf = viewerId === userId;
      let isFollower = false;
      
      if (viewerId && !isSelf) {
        // 检查是否是粉丝
        const followStatus = await Follow.findOne({ followerId: viewerId, followingId: userId });
        isFollower = !!followStatus;
      }
      
      // 获取用户的帖子
      const activePosts = await getPostsByUserId(userId, false);
      
      // 根据用户的帖子时间范围设置过滤帖子
      const postDisplayRange = user.settings?.privacy?.postDisplayRange || 'all';
      const filteredPostsByTime = filterPostsByTimeRange(activePosts, postDisplayRange, isSelf);
      
      // 根据帖子可见性过滤帖子
      const filteredPosts = filterPostsByVisibility(filteredPostsByTime, userId, viewerId, isFollower);
      
      // 根据隐私设置过滤用户信息（白名单制：他人仅公开字段，敏感 PII 不下发）
      // 管理员查看任意档案时与本人同等可见（后台审计需要）
      // 管理员判定统一走 role / UUID 白名单：User schema 里没有 isAdmin 字段
      // （此前 select('isAdmin') 恒为 undefined，导致管理员看他人档案被降级成访客视图）
      const { getAdminUsers: getAdminUserIdsForView } = require('../config/constants');
      const viewer = viewerId && !isSelf ? await User.findOne({ id: viewerId }).select('role').lean() : null;
      const viewerIsAdmin = !!(viewer && (viewer.role === 'admin' || getAdminUserIdsForView().includes(viewerId)));
      const safeUser = filterUserInfoByPrivacy(user, isSelf, isFollower, viewerIsAdmin);

      // 计算用户统计数据
      const userStats = {
        postCount: filteredPosts.length,
        commentCount: user.commentCount || 0,
        totalLikes: filteredPosts.reduce((sum, post) => sum + (post.likes || 0), 0),
        totalViews: filteredPosts.reduce((sum, post) => sum + (post.viewCount || 0), 0),
        joinDate: user.createdAt,
        lastLogin: isSelf ? user.lastLogin : null
      };
      
      res.json(generateSuccessResponse({
        user: safeUser,
        stats: userStats,
        recentPosts: filteredPosts.slice(0, 10),
        isSelf,
        isFollower
      }));
    } catch (error) {
      logger.logError('获取用户资料失败', { error: error.message, userId: req.params.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 修改用户资料
  async updateUserProfile(req, res) {
    try {
      // 安全：仅允许修改自己的资料
      const userId = req.user.id;
      const { currentPassword, newPassword, username, settings, school, enrollmentYear, className, birthday, gender, signature, profileExtra } = req.body;
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      const updateData = {};
      
      // 验证当前密码（如果要修改密码）
      if (newPassword) {
        if (!currentPassword) {
          return res.status(400).json(generateErrorResponse('请输入当前密码'));
        }
        
        const isCurrentPasswordValid = await comparePassword(currentPassword, user.password);
        if (!isCurrentPasswordValid) {
          return res.status(401).json(generateErrorResponse('当前密码错误'));
        }

        // 与 changePassword 保持一致：资料接口同样不能绕过密码长度策略
        const passwordPolicyError = getPasswordPolicyError(newPassword);
        if (passwordPolicyError) {
          return res.status(400).json(generateErrorResponse(passwordPolicyError));
        }
        
        // 加密新密码
        updateData.password = await hashPassword(newPassword);
        // 与 changePassword / forgotPasswordReset 保持一致：passwordChangedAt 是 jwtAuth 与
        // refreshToken 判定「旧令牌是否失效」的唯一依据。漏写会让改密前签发的 access/refresh
        // token 继续有效最长 30 天 —— 而改密往往正是因为怀疑凭据泄露。
        updateData.passwordChangedAt = new Date();
      }
      
      // 更新用户名（如果提供了）
      if (username && username !== user.username) {
        // 字符集强校验：用户名不允许 HTML/JS 危险字符
        if (!isValidUsername(username)) {
          return res.status(400).json(generateErrorResponse('用户名格式不正确：2-20位中文、字母、数字或下划线'));
        }
        // 检查用户名是否已存在（直接查询，避免全量加载）
        const existingUser = await User.findOne({ username, id: { $ne: userId } });
        if (existingUser) {
          return res.status(400).json(generateErrorResponse('用户名已存在'));
        }
        updateData.username = username;
      }
      
      // 更新学校（如果提供了）
      if (school && school !== user.school) {
        if (!isValidSchoolName(school)) {
          return res.status(400).json(generateErrorResponse('学校名称格式不正确：2-50个字符，不能包含 < > " \' ` \\ 等特殊字符'));
        }
        updateData.school = school;
      }
      
      // 更新入学年份（如果提供了）
      if (enrollmentYear && enrollmentYear !== user.enrollmentYear) {
        updateData.enrollmentYear = parseInt(enrollmentYear);
        // 重新计算年级
        const currentGrade = calculateCurrentGrade(enrollmentYear);
        updateData.grade = currentGrade;
      }
      
      // 更新班级（如果提供了）
      if (className && className !== user.className) {
        if (!isValidClassName(className)) {
          return res.status(400).json(generateErrorResponse('班级格式不正确：1-30个字符，不能包含 < > " \' ` \\ 等特殊字符'));
        }
        updateData.className = className;
      }
      
      // 更新出生日期（如果提供了）
      if (birthday !== undefined) {
        if (birthday) {
          // 只接受 YYYY-MM-DD，否则 Mongoose 会抛 CastError 变成 500
          if (!/^\d{4}-\d{2}-\d{2}$/.test(String(birthday))) {
            return res.status(400).json(generateErrorResponse('出生日期格式不正确，应为 YYYY-MM-DD'));
          }
          const d = new Date(birthday + 'T00:00:00Z');
          if (isNaN(d.getTime())) {
            return res.status(400).json(generateErrorResponse('出生日期不是有效日期'));
          }
          updateData.birthday = birthday;
        } else {
          updateData.birthday = null;
        }
      }
      
      // 更新性别（如果提供了）
      if (gender !== undefined) {
        const validGenders = ['male', 'female', 'other', 'secret', ''];
        if (gender && !validGenders.includes(gender)) {
          return res.status(400).json(generateErrorResponse('无效的性别值'));
        }
        // "secret" 在客户端表示保密，映射为空字符串（不在资料页显示）
        updateData.gender = (gender === 'secret') ? '' : (gender || '');
      }
      
      // 更新个性签名（如果提供了）
      if (signature !== undefined) {
        if (!isValidSignature(signature)) {
          return res.status(400).json(generateErrorResponse('个性签名不能超过100个字符，且不能包含 < >'));
        }
        const currentSettings = user.settings || {};
        updateData.settings = { ...currentSettings, ...updateData.settings, signature: signature || '' };
      }

      // 更新论坛类型扩展资料（非校园类型：tech/community 等动态字段）
      if (profileExtra !== undefined && profileExtra !== null && typeof profileExtra === 'object') {
        const { readConfig } = require('../utils/configUtils');
        const { isValidForumType, validateProfileExtra, sanitizeProfileExtra } = require('../config/forumTypes');
        const cfgType = readConfig().forum?.type;
        const forumType = isValidForumType(cfgType) ? cfgType : 'campus';
        if (forumType !== 'campus') {
          const mergedExtra = { ...(user.profileExtra || {}), ...profileExtra };
          const extraCheck = validateProfileExtra(forumType, mergedExtra);
          if (!extraCheck.ok) {
            return res.status(400).json(generateErrorResponse(extraCheck.errors[0]));
          }
          updateData.profileExtra = sanitizeProfileExtra(forumType, extraCheck.sanitized);
        }
      }

      // 更新头像（如果上传了新头像文件）
      // avatarUpload 中间件已做扩展名↔mimetype 白名单校验（jpg/png/gif/webp）
      if (req.file) {
        removeOldAvatarFile(user.avatar);
        updateData.avatar = `/images/avatars/${req.file.filename}`;
      }
      
      // 更新设置（如果提供了）
      if (settings && typeof settings === 'object') {
        // 确保用户有settings对象
        const currentSettings = user.settings || {};
        
        // 合并设置（浅合并），保留已有的 signature 更新
        updateData.settings = { ...currentSettings, ...updateData.settings, ...settings };
      }
      
      const updatedUser = await updateUser(userId, updateData);
      
      // 清除用户缓存
      await userCache.delete(userId);
      
      const { password: _, ...safeUser } = updatedUser;
      
      res.json(generateSuccessResponse({ user: safeUser }, '资料更新成功'));
    } catch (error) {
      // 唯一索引冲突（并发改名为同一用户名/邮箱）：数据库兜底，转成可读的 400
      if (error.code === 11000) {
        logger.logWarn('资料更新失败：唯一字段冲突', { keyValue: error.keyValue, userId });
        return res.status(400).json(generateErrorResponse('用户名或邮箱已被占用'));
      }
      logger.logError('更新用户资料失败', { error: error.message, userId });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 更新用户设置
  async updateUserSettings(req, res) {
    try {
      // 安全：仅允许修改自己的设置
      const userId = req.user.id;
      // 支持两种格式：直接发送设置对象，或发送 { settings: {...} }
      const settings = req.body.settings || req.body;
      
      if (!settings || typeof settings !== 'object' || Object.keys(settings).length === 0) {
        return res.status(400).json(generateErrorResponse('设置数据无效'));
      }

      // 本接口同样能写 settings.signature，必须与 updateUserProfile 同层校验（否则可绕过）
      if (settings.signature !== undefined && !isValidSignature(settings.signature)) {
        return res.status(400).json(generateErrorResponse('个性签名不能超过100个字符，且不能包含 < >'));
      }
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      // 确保用户有settings对象
      const currentSettings = user.settings || {};
      
      // 深度合并设置
      const mergedSettings = { ...currentSettings };
      
      // 处理隐私设置的深度合并
      if (settings.privacy) {
        mergedSettings.privacy = {
          ...currentSettings.privacy,
          ...settings.privacy
        };
        
        // 处理 profileVisibility 的深度合并
        if (settings.privacy.profileVisibility) {
          mergedSettings.privacy.profileVisibility = {
            ...(currentSettings.privacy?.profileVisibility || {}),
            ...settings.privacy.profileVisibility
          };
        }
      }
      
      // 合并其他设置
      Object.keys(settings).forEach(key => {
        if (key !== 'privacy') {
          mergedSettings[key] = settings[key];
        }
      });
      
      const updateData = { settings: mergedSettings };
      
      const updatedUser = await updateUser(userId, updateData);
      
      // 清除用户缓存
      await userCache.delete(userId);
      
      const { password: _, ...safeUser } = updatedUser;
      
      res.json(generateSuccessResponse({ user: safeUser }, '设置更新成功'));
    } catch (error) {
      logger.logError('更新用户设置失败', { error: error.message, userId: req.params.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 上传用户头像
  async uploadAvatar(req, res) {
    try {
      // 安全：仅允许上传到自己的账户
      const userId = req.user.id;
      
      if (!req.file) {
        return res.status(400).json(generateErrorResponse('请选择要上传的头像图片'));
      }
      
      // 验证文件类型（二次防御，与 multer fileFilter 一致；SVG 一律拒绝防脚本注入）
      const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/avif', 'image/heic', 'image/heif'];
      if (!allowedTypes.includes(req.file.mimetype)) {
        return res.status(400).json(generateErrorResponse('只支持 JPG、PNG、GIF、WEBP 格式的图片'));
      }
      
      // 验证文件大小（10MB限制）
      const maxSize = 10 * 1024 * 1024;
      if (req.file.size > maxSize) {
        return res.status(400).json(generateErrorResponse('图片大小不能超过 10MB'));
      }
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      // 更新用户头像路径（清理被替换的旧头像文件，避免无限堆积）
      removeOldAvatarFile(user.avatar);
      const avatar = `/images/avatars/${req.file.filename}`;
      const updatedUser = await updateUser(userId, { avatar });
      
      // 清除用户缓存
      await userCache.delete(userId);
      
      const { password: _, ...safeUser } = updatedUser;
      
      res.json(generateSuccessResponse({ 
        user: safeUser, 
        avatarUrl: avatar 
      }, '头像上传成功'));
    } catch (error) {
      logger.logError('上传头像失败', { error: error.message, userId: req.params.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 删除用户头像
  async removeAvatar(req, res) {
    try {
      // 安全：仅允许删除自己的头像
      const userId = req.user.id;
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      // 删除头像（设置为null，使用默认头像），并清理旧头像文件
      removeOldAvatarFile(user.avatar);
      const updatedUser = await updateUser(userId, { avatar: null });
      
      // 清除用户缓存
      await userCache.delete(userId);
      
      const { password: _, ...safeUser } = updatedUser;
      
      res.json(generateSuccessResponse({ 
        user: safeUser 
      }, '头像已移除'));
    } catch (error) {
      logger.logError('删除头像失败', { error: error.message, userId: req.params.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 验证用户登录状态
  async verifyAuth(req, res) {
    try {
      // 身份必须来自 JWT 认证中间件（optionalAuth），绝不信任客户端 body 参数
      const userId = req.user?.id;

      if (!userId) {
        return res.status(401).json(generateErrorResponse('请先登录'));
      }
      
      // 优先从Redis缓存获取用户信息
      let user = await userCache.get(userId);
      
      if (!user) {
        // 缓存未命中，从数据库获取
        user = await getUserById(userId);
        
        if (!user) {
          return res.status(404).json(generateErrorResponse('用户不存在'));
        }
        
        // 缓存用户信息
        const { password: _, _id, __v, ...safeUser } = user;
        await userCache.set(userId, safeUser);
        user = safeUser;
      }
      
      // 检查是否是管理员（role 优先，其次 UUID 白名单；不再使用可被改绑的 qq 判据）
      const isAdmin = isAdminUser(user);
      
      // 检查用户是否被禁用
      const isBanned = user.isActive === false;
      
      res.json(generateSuccessResponse({ 
        user: user,
        isAdmin: isAdmin,
      isBanned: isBanned,
      valid: true
    }, '用户验证通过'));
    } catch (error) {
      logger.logError('验证用户状态失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 发送邮箱修改验证码（需要验证当前密码）
  async sendEmailChangeCode(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { currentPassword, newEmail } = req.body;

      if (!currentPassword) {
        return res.status(400).json(generateErrorResponse('请输入当前密码'));
      }

      if (!newEmail) {
        return res.status(400).json(generateErrorResponse('请输入新邮箱'));
      }

      // 验证邮箱格式
      if (!emailRegex.test(newEmail)) {
        return res.status(400).json(generateErrorResponse('请输入有效的邮箱地址'));
      }

      // 获取用户信息
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证当前密码
      const isPasswordValid = await comparePassword(currentPassword, user.password);
      if (!isPasswordValid) {
        logger.logSecurityEvent('邮箱修改验证码发送失败：密码错误', { userId, ip: req.ip });
        return res.status(401).json(generateErrorResponse('当前密码错误'));
      }

      // 检查新邮箱是否已被注册
      const { isEmailRegistered } = require('../utils/dataUtils');
      if (await isEmailRegistered(newEmail)) {
        return res.status(400).json(generateErrorResponse('该邮箱已被其他用户使用'));
      }

      // 发送验证码到新邮箱
      await sendVerificationEmail(newEmail, 'emailChange');

      logger.logUserAction('发送邮箱修改验证码', userId, user.username, { newEmail, ip: req.ip });

      res.json(generateSuccessResponse({}, '验证码已发送到新邮箱'));
    } catch (error) {
      logger.logError('发送邮箱修改验证码失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse(error.message || '发送验证码失败', 500));
    }
  },

  // 验证邮箱修改并完成修改
  async verifyEmailChange(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { verificationCode, newEmail } = req.body;

      if (!verificationCode) {
        return res.status(400).json(generateErrorResponse('验证码不能为空'));
      }

      if (!newEmail) {
        return res.status(400).json(generateErrorResponse('新邮箱不能为空'));
      }

      // 获取用户信息
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证验证码（绑定 emailChange 场景）
      const codeVerification = await verifyCode(newEmail, verificationCode, 'emailChange');
      if (!codeVerification.valid) {
        logger.logSecurityEvent('邮箱修改验证码验证失败', { userId, newEmail, ip: req.ip });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      // 再次检查邮箱是否已被注册
      const { isEmailRegistered } = require('../utils/dataUtils');
      if (await isEmailRegistered(newEmail)) {
        return res.status(400).json(generateErrorResponse('该邮箱已被其他用户使用'));
      }

      // 更新邮箱
      const updatedUser = await updateUser(userId, { email: newEmail.toLowerCase() });
      // 清掉用户缓存：否则 /auth/verify 会在 TTL（30 分钟）内继续返回旧邮箱
      await userCache.delete(userId);

      logger.logUserAction('邮箱修改成功', userId, user.username, { 
        oldEmail: user.email, 
        newEmail: newEmail.toLowerCase(), 
        ip: req.ip 
      });

      const { password: _, ...safeUser } = updatedUser;

      res.json(generateSuccessResponse({ user: safeUser }, '邮箱修改成功'));
    } catch (error) {
      logger.logError('验证邮箱修改失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 修改QQ号
  async changeQQ(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { newQQ, qq, currentPassword } = req.body;
      const qqNumber = newQQ || qq;

      if (!qqNumber) {
        return res.status(400).json(generateErrorResponse('请输入新QQ号'));
      }

      // 验证QQ号格式
      const qqRegex = /^[1-9]\d{4,14}$/;
      if (!qqRegex.test(qqNumber)) {
        return res.status(400).json(generateErrorResponse('请输入有效的QQ号（5-15位数字）'));
      }

      // 获取用户信息
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证当前密码（防止会话被冒用时静默修改账号信息）
      if (!currentPassword) {
        return res.status(400).json(generateErrorResponse('请输入当前密码'));
      }
      const isPasswordValid = await comparePassword(currentPassword, user.password);
      if (!isPasswordValid) {
        logger.logSecurityEvent('QQ号修改失败：密码错误', { userId, ip: req.ip });
        return res.status(401).json(generateErrorResponse('当前密码错误'));
      }

      // 检查新QQ号是否已被其他用户使用
      if (await isQQRegistered(qqNumber) && user.qq !== qqNumber) {
        return res.status(400).json(generateErrorResponse('该QQ号已被其他用户使用'));
      }

      // 拒绝绑定处于管理员白名单中的 QQ：
      // 管理员纳新时若把「尚未注册的 QQ」写进白名单，改绑该 QQ 即可拿到后台权限（纳新窗口期漏洞）。
      // 白名单现已落地为 UUID，这里作为纵深防御继续拦截。
      // 注：管理员白名单已从 QQ 号改为用户 UUID，用 QQ 号比对恒为 false（永不命中），
      // 这段死检查已移除；真正的防线是「纳新时白名单只写 UUID」这一约定。
      // 若未来白名单重新引入 QQ 号，请在此处通过 getAdminUsers() 恢复拦截。

      // 更新QQ号
      await updateUser(userId, { qq: qqNumber });
      // 清掉用户缓存：否则 /auth/verify 会在 TTL（30 分钟）内继续返回旧 QQ
      await userCache.delete(userId);

      // 重新获取更新后的用户信息
      const updatedUser = await getUserById(userId);

      logger.logUserAction('QQ号修改成功', userId, user.username, { 
        oldQQ: user.qq, 
        newQQ: qqNumber, 
        ip: req.ip 
      });

      const { password: _, ...safeUser } = updatedUser;

      res.json(generateSuccessResponse({ user: safeUser }, 'QQ号修改成功'));
    } catch (error) {
      logger.logError('修改QQ号失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 刷新访问令牌
  async refreshToken(req, res) {
    try {
      const {
        extractToken, verifyToken, generateAccessToken, generateRefreshToken,
        setAuthCookies, invalidateToken
      } = require('../middleware/jwtAuth');

      // 令牌来源：请求体（API 客户端）→ HttpOnly Cookie（浏览器端不持有 refresh 原文）
      const refreshToken = req.body?.refreshToken || extractToken(req, 'refresh');

      if (!refreshToken) {
        return res.status(400).json(generateErrorResponse('刷新令牌不能为空'));
      }

      // 验证刷新令牌
      const result = verifyToken(refreshToken);

      if (!result.valid || result.decoded.type !== 'refresh') {
        return res.status(401).json(generateErrorResponse('无效的刷新令牌'));
      }

      // 检查刷新令牌是否已注销（登出/改密后旧 refresh token 不得继续换新 access token）
      const { getRedisClient } = require('../utils/redisUtils');
      try {
        const redis = getRedisClient();
        if (redis) {
          const isBlacklisted = await redis.get(`token_blacklist:${refreshToken}`);
          if (isBlacklisted) {
            return res.status(401).json(generateErrorResponse('刷新令牌已失效，请重新登录'));
          }
        }
      } catch (redisError) {
        // Redis 不可用时跳过黑名单检查，不阻断刷新
        logger.logWarn('刷新令牌黑名单检查跳过（Redis不可用）', { error: redisError.message });
      }

      // 获取用户信息
      const user = await getUserById(result.decoded.userId);
      if (!user) {
        return res.status(401).json(generateErrorResponse('用户不存在'));
      }

      // 被封禁账号不得继续用 refresh token 续期（此前 refresh 只校验 passwordChangedAt）
      if (user.isActive === false) {
        return res.status(403).json(generateErrorResponse('该账号已被封禁，无法刷新登录状态'));
      }

      // 密码变更后旧 refresh token 失效检查（与 jwtAuth.authenticateUser 同款判据）：
      // 否则改密 / 忘记密码重置后，被盗的 refresh token 仍能持续换取新 access token（最长 30 天）
      // 容差 1 秒：passwordChangedAt 为毫秒精度、token iat 为秒精度
      if (user.passwordChangedAt && result.decoded.iat) {
        const changedAt = new Date(user.passwordChangedAt).getTime();
        if (result.decoded.iat * 1000 + 1000 < changedAt) {
          return res.status(401).json(generateErrorResponse('登录已失效，请重新登录'));
        }
      }

      // 生成新的访问令牌
      const newAccessToken = generateAccessToken(user.id, {
        username: user.username,
        qq: user.qq
      });

      // ---- refresh token 轮换 ----
      // 原先 refresh 只换 access，refresh 本身长期不变：一旦泄露，攻击者可以在
      // 整个有效期（30 天）内反复换取新 access，而真正的用户毫不知情。
      // 现在每次刷新都签发新的 refresh，并把旧的加入黑名单（TTL = 其剩余有效期），
      // 于是每个 refresh 只能用一次 —— 被截获的令牌在正常用户刷新一次后即失效。
      //
      // 兼容性：Android 客户端已同步改为接收并保存响应体里的 refreshToken，
      // 否则下一次刷新会拿旧 token 撞黑名单导致掉登录。
      const newRefreshToken = generateRefreshToken(user.id);
      await invalidateToken(refreshToken);

      // 刷新成功后同步更新 Cookie 里的令牌（浏览器端无需自行存储）
      const { isApiClient } = require('../middleware/jwtAuth');
      setAuthCookies(req, res, { accessToken: newAccessToken, refreshToken: newRefreshToken });

      // 仅原生客户端从响应体取新令牌；浏览器侧已通过 Cookie 更新
      res.json(generateSuccessResponse(
        isApiClient(req) ? { token: newAccessToken, refreshToken: newRefreshToken } : {},
        '令牌刷新成功'
      ));
    } catch (error) {
      logger.logError('刷新令牌失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 用户登出
  async logout(req, res) {
    try {
      const { extractToken, invalidateToken, clearAuthCookies } = require('../middleware/jwtAuth');
      // 优先用请求体里的 token（API 客户端），否则用 Cookie 里的（浏览器）
      const token = req.body?.token || extractToken(req);

      if (token) {
        await invalidateToken(token);
      }

      // 吊销 refresh token：否则登出后被盗的 refresh token 仍能持续换取新 access（最长 30 天）。
      // token_blacklist 只在 refreshToken 接口里被检查，不写进去那次检查等于形同虚设。
      const refreshToken = req.body?.refreshToken || extractToken(req, 'refresh');
      if (refreshToken) {
        await invalidateToken(refreshToken);
      }

      // 清掉 HttpOnly Cookie，浏览器端不需要（也无法）自行清除
      clearAuthCookies(res);

      logger.logSecurityEvent('logout', {
        ip: req.ip,
        userId: req.user?.id
      });

      res.json(generateSuccessResponse({}, '登出成功'));
    } catch (error) {
      logger.logError('登出失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 管理员登出
  async adminLogout(req, res) {
    try {
      const { extractToken, invalidateToken, clearAuthCookies } = require('../middleware/jwtAuth');
      const token = req.body?.token || extractToken(req, 'admin');

      if (token) {
        await invalidateToken(token, true);
      }

      clearAuthCookies(res);

      logger.logSecurityEvent('admin_logout', {
        ip: req.ip,
        adminId: req.admin?.id
      });

      res.json(generateSuccessResponse({}, '管理员登出成功'));
    } catch (error) {
      logger.logError('管理员登出失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 发送账户注销验证码
  async sendDeletionCode(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { password } = req.body;

      if (!password) {
        return res.status(400).json(generateErrorResponse('密码不能为空'));
      }

      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证密码
      const isPasswordValid = await comparePassword(password, user.password);
      if (!isPasswordValid) {
        logger.logSecurityEvent('账户注销验证码发送失败：密码错误', { userId, ip: req.ip });
        return res.status(401).json(generateErrorResponse('密码错误'));
      }

      // 发送验证码邮件
      await sendVerificationEmail(user.email, 'deletion');

      logger.logUserAction('发送账户注销验证码', userId, user.username, {
        ip: req.ip
      });

      res.json(generateSuccessResponse({ 
        maskedEmail: user.email.replace(/(.{2})(.*)(@.*)/, '$1***$3') 
      }, '验证码已发送到您的邮箱'));
    } catch (error) {
      logger.logError('发送账户注销验证码失败', { error: error.message });
      res.status(500).json(generateErrorResponse(error.message || '发送验证码失败', 500));
    }
  },

  // 注销用户账户
  async deleteAccount(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人账户
      const userId = req.user.id;
      const { password, verificationCode, keepData } = req.body;

      if (!password || !verificationCode) {
        return res.status(400).json(generateErrorResponse('缺少必要参数'));
      }

      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 验证密码
      const isPasswordValid = await comparePassword(password, user.password);
      if (!isPasswordValid) {
        logger.logSecurityEvent('账户注销失败：密码错误', { userId, ip: req.ip });
        return res.status(401).json(generateErrorResponse('密码错误'));
      }

      // 验证验证码
      const codeVerification = await verifyCode(user.email, verificationCode, 'deletion');
      if (!codeVerification.valid) {
        logger.logSecurityEvent('账户注销失败：验证码错误', { userId, ip: req.ip });
        return res.status(400).json(generateErrorResponse(codeVerification.message));
      }

      const keepPosts = keepData === true || keepData === 'true';
      const Post = require('../models/Post');
      const Follow = require('../models/Follow');
      const Favorite = require('../models/Favorite');
      const Notification = require('../models/Notification');
      const Blacklist = require('../models/Blacklist');
      const Message = require('../models/Message');
      const Conversation = require('../models/Conversation');
      const User = require('../models/User');

      // 如果不保留数据，删除用户相关数据
      // 评论是 Post 的内嵌子文档（含 userId / username），必须单独处理，
      // 否则注销后仍会原样留在他人帖子下（隐私残留）。
      if (keepPosts) {
        // 保留帖子：把该用户在所有帖子里的评论匿名化（内容保留、身份抹除）
        await Post.updateMany(
          { 'comments.userId': userId },
          { $set: { 'comments.$[c].userId': 'deleted_' + userId, 'comments.$[c].username': '已注销用户' } },
          { arrayFilters: [{ 'c.userId': userId }] }
        );
      } else {
        // 不保留：从所有帖子里彻底移除该用户的评论与点赞关系
        await Post.updateMany(
          { $or: [{ 'comments.userId': userId }, { likedBy: userId }, { dislikedBy: userId }] },
          { $pull: { comments: { userId }, likedBy: userId, dislikedBy: userId } }
        );
      }

      if (!keepPosts) {
        // 删除用户的所有帖子
        await Post.deleteMany({ userId });
        
        // 删除用户的所有收藏
        await Favorite.deleteMany({ userId });
        
        // 删除用户的黑名单
        // 字段名是 blockerId / blockedId（见 models/Blacklist.js），
        // 此前写成 blocker / blocked 两个分支都不匹配，导致注销后拉黑记录一行都删不掉
        await Blacklist.deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] });
      } else {
        // 保留数据但匿名化帖子
        await Post.updateMany(
          { userId },
          { 
            $set: { 
              userId: 'deleted_' + userId,
              username: '已注销用户'
            } 
          }
        );
      }
      
      // 删除关注关系
      await Follow.deleteMany({ $or: [{ followerId: userId }, { followingId: userId }] });
      
      // 删除通知
      // Notification 的字段是 userId（接收者）/ fromUserId（触发者），
      // 此前用的 recipientId / senderId 不存在 → 通知一条都删不掉
      await Notification.deleteMany({ $or: [{ userId }, { fromUserId: userId }] });
      
      // 删除消息和会话
      // Message 的字段是 senderId / receiverId，
      // 此前把接收侧写成 recipientId → 别人发来的私信在注销后仍留在库里（隐私残留）
      await Message.deleteMany({ $or: [{ senderId: userId }, { receiverId: userId }] });
      await Conversation.deleteMany({ participants: userId });
      
      // 删除用户头像文件
      if (user.avatar) {
        const fs = require('fs');
        const path = require('path');
        const avatarPath = path.join(__dirname, '../../public', user.avatar);
        if (fs.existsSync(avatarPath)) {
          fs.unlinkSync(avatarPath);
        }
      }
      
      // 删除用户账户
      await User.deleteOne({ id: userId });
      
      // 清除缓存
      await userCache.delete(userId);
      
      logger.logUserAction('账户注销成功', userId, user.username, {
        ip: req.ip,
        keepData: keepPosts
      });

      // 账号已删除，清掉认证 Cookie
      const { clearAuthCookies } = require('../middleware/jwtAuth');
      clearAuthCookies(res);

      res.json(generateSuccessResponse({}, '账户已注销'));
    } catch (error) {
      logger.logError('注销账户失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 获取通知设置
  async getNotificationSettings(req, res) {
    try {
      // userId 来自已认证的 JWT（路由已加 authenticateUser），不信任 params.userId
      const userId = req.user.id;
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      const settings = user.settings?.notifications || {
        like: true,
        comment: true,
        commentReply: true,
        commentLike: true,
        follow: true,
        system: true
      };
      
      res.json(generateSuccessResponse({ settings }));
    } catch (error) {
      logger.logError('获取通知设置失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 更新通知设置
  async updateNotificationSettings(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人设置
      const userId = req.user.id;
      const { type, enabled, ...batchSettings } = req.body;
      
      // 支持逐个更新（旧API）和批量更新（新API）
      const settings = {};
      
      if (type) {
        // 旧API：{ type: 'like', enabled: true }
        settings[type] = enabled === 'true' || enabled === true;
      } else if (Object.keys(batchSettings).length > 0) {
        // 新API：{ like: true, comment: true, ... }
        Object.assign(settings, batchSettings);
      } else {
        return res.status(400).json(generateErrorResponse('缺少必要参数'));
      }
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      if (!user.settings) {
        user.settings = {};
      }
      if (!user.settings.notifications) {
        user.settings.notifications = {
          like: true,
          comment: true,
          commentReply: true,
          commentLike: true,
          follow: true,
          system: true
        };
      }
      
      // 合并新设置
      Object.assign(user.settings.notifications, settings);
      await updateUser(userId, { 'settings.notifications': user.settings.notifications });
      
      res.json(generateSuccessResponse({}, '设置已更新'));
    } catch (error) {
      logger.logError('更新通知设置失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 更新隐私设置
  async updatePrivacySettings(req, res) {
    try {
      // userId 来自已认证的 JWT，防止操作他人设置
      const userId = req.user.id;
      const { field, value, ...batchSettings } = req.body;
      
      // 支持逐个更新（旧API）和批量更新（新API）
      const settings = {};
      
      if (field) {
        // 旧API：{ field: 'hideBlockedPosts', value: true }
        settings[field] = value;
      } else if (Object.keys(batchSettings).length > 0) {
        // 新API：{ hideBlockedPosts: true, hideBlockedComments: false, ... }
        Object.assign(settings, batchSettings);
      } else {
        return res.status(400).json(generateErrorResponse('缺少必要参数'));
      }
      
      const user = await getUserById(userId);
      
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }
      
      // 批量更新：直接保存整个隐私设置对象
      // 前端发送 { hideBlockedPosts, hideBlockedComments, postDisplayRange, profileVisibility, ... }
      // 保存到 settings.privacy 路径下
      if (!user.settings) {
        user.settings = {};
      }
      user.settings.privacy = { ...(user.settings.privacy || {}), ...settings };
      await updateUser(userId, { 'settings.privacy': user.settings.privacy });
      
      // 兼容旧 API：同步更新 top-level privacySettings
      if (!user.privacySettings) {
        user.privacySettings = {
          gender: 'public', birthday: 'public', school: 'public',
          signature: 'public', joinDate: 'public', lastLogin: 'public'
        };
      }
      if (field) {
        user.privacySettings[field] = value;
        await updateUser(userId, { privacySettings: user.privacySettings });
      }
      
      res.json(generateSuccessResponse({}, '设置已更新'));
    } catch (error) {
      logger.logError('更新隐私设置失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 导出用户个人数据
  async exportData(req, res) {
    try {
      const userId = req.user.id;

      const user = await getUserById(userId);
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      // 获取请求中指定的导出范围（默认导出全部）
      const { include = 'all' } = req.query;
      const includeAll = include === 'all';
      const includes = include.split(',').map(s => s.trim());
      const want = (key) => includeAll || includes.includes(key);

      const exportResult = {
        exportedAt: new Date().toISOString(),
        exportVersion: '1.0',
        userId: user.id
      };

      // 基本资料
      if (want('profile')) {
        exportResult.profile = {
          username: user.username,
          email: user.email,
          qq: user.qq,
          gender: user.gender,
          birthday: user.birthday,
          school: user.school,
          enrollmentYear: user.enrollmentYear,
          className: user.className,
          grade: user.grade,
          avatar: user.avatar,
          createdAt: user.createdAt,
          lastLogin: user.lastLogin,
          signature: user.settings?.signature || ''
        };
      }

      // 帖子
      if (want('posts')) {
        const Post = require('../models/Post');
        const posts = await Post.find({ userId: user.id }).sort({ timestamp: -1 }).lean();
        exportResult.posts = posts.map(p => ({
          id: p.id,
          title: p.title,
          content: p.content,
          category: p.categoryId || null,
          timestamp: p.timestamp,
          likes: p.likes || 0,
          views: p.viewCount || 0,
          visibility: p.visibility || 'public',
          tags: p.tags || [],
          images: (p.images || []).map(img => img.url)
        }));
      }

      // 收藏
      if (want('favorites')) {
        const Favorite = require('../models/Favorite');
        const favorites = await Favorite.find({ userId: user.id }).sort({ createdAt: -1 }).lean();
        exportResult.favorites = favorites.map(f => ({
          postId: f.postId,
          tagId: f.tagId || null,
          createdAt: f.createdAt
        }));
      }

      // 关注 / 粉丝
      if (want('follows')) {
        const Follow = require('../models/Follow');
        const following = await Follow.find({ followerId: user.id }).lean();
        const followers = await Follow.find({ followingId: user.id }).lean();
        exportResult.follows = {
          followingCount: following.length,
          followingIds: following.map(f => f.followingId),
          followerCount: followers.length,
          followerIds: followers.map(f => f.followerId)
        };
      }

      // 私信会话列表
      // 修正：Conversation 的字段是 updatedAt + lastMessage 子文档，
      // 不存在 lastMessageAt / messageCount（此前排序是空操作、导出值恒为 undefined）
      if (want('messages')) {
        const Conversation = require('../models/Conversation');
        const conversations = await Conversation.find({
          participants: user.id
        }).sort({ updatedAt: -1 }).lean();
        exportResult.conversations = conversations.map(c => ({
          id: c.id,
          participants: c.participants,
          updatedAt: c.updatedAt,
          lastMessage: c.lastMessage || null
        }));
      }

      // 通知记录
      // 修正：字段为 userId / fromUserId / read / timestamp，
      // 不存在 recipientId / senderId / isRead / createdAt（此前导出恒为空数组 + 全 null 字段）
      if (want('notifications')) {
        const Notification = require('../models/Notification');
        const notifications = await Notification.find({
          $or: [{ userId: user.id }, { target: 'all' }]
        })
          .sort({ timestamp: -1 })
          .limit(200)
          .lean();
        exportResult.notifications = notifications.map(n => ({
          type: n.type,
          target: n.target,
          fromUserId: n.fromUserId || null,
          content: n.content || n.message || null,
          // 广播通知的已读状态按用户记录在 readBy 里，个人通知用 read
          read: n.target === 'all'
            ? (Array.isArray(n.readBy) ? n.readBy.includes(user.id) : false)
            : !!n.read,
          timestamp: n.timestamp
        }));
      }

      // 设置
      if (want('settings')) {
        const { password: _p, _id, __v, ...safeUser } = user.toObject ? user.toObject() : { ...user };
        exportResult.settings = safeUser.settings || {};
      }

      logger.logUserAction('用户导出个人数据', userId, user.username, {
        include,
        ip: req.ip
      });

      // 以 attachment JSON 文件流形式返回
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="my-data-${user.id}-${Date.now()}.json"`
      );
      return res.json(exportResult);
    } catch (error) {
      logger.logError('导出用户数据失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 导入用户数据（从 JSON 文件）
  async importData(req, res) {
    try {
      const userId = req.user.id;
      const user = await getUserById(userId);
      if (!user) {
        return res.status(404).json(generateErrorResponse('用户不存在'));
      }

      let data;
      try {
        data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      } catch (_) {
        return res.status(400).json(generateErrorResponse('无效的 JSON 格式'));
      }

      // 校验格式版本
      if (!data.exportVersion || !data.userId) {
        return res.status(400).json(
          generateErrorResponse('文件格式无效：这不是有效的校园论坛数据导出文件')
        );
      }

      // 只接受本人导出的文件：data.userId 来自文件内容（客户端可任意编辑），
      // 不校验就等于允许把他人导出文件的内容「搬」进自己账号
      if (data.userId !== userId) {
        logger.logSecurityEvent('导入数据被拒绝：文件属主与当前用户不一致', {
          userId,
          fileUserId: data.userId,
          ip: req.ip
        });
        return res.status(403).json(generateErrorResponse('只能导入本人的数据导出文件', 403));
      }

      // 单次导入配额：导出文件是客户端可构造的 JSON，不限量等于开放批量写库入口
      const IMPORT_LIMITS = { posts: 500, favorites: 1000, follows: 500 };

      const { include = 'all' } = req.query;
      const includeAll = include === 'all';
      const includes = include.split(',').map(s => s.trim());
      const want = (key) => includeAll || includes.includes(key);

      const result = {
        postsImported: 0,
        postsSkipped: 0,
        favoritesImported: 0,
        favoritesSkipped: 0,
        followsImported: 0,
        followsSkipped: 0,
        settingsApplied: false,
        skippedTypes: []
      };

      // 帖子导入：建立 oldPostId → newPostId 映射
      const postIdMap = {}; // oldPostId → newPostId
      if (want('posts') && Array.isArray(data.posts) && data.posts.length > 0) {
        const Post = require('../models/Post');
        const postsToImport = data.posts.slice(0, IMPORT_LIMITS.posts);
        result.postsSkipped += data.posts.length - postsToImport.length; // 超出配额的部分计入跳过
        for (const p of postsToImport) {
          try {
            const newId = require('uuid').v4();
            const now = Date.now();
            const newPost = new Post({
              id: newId,
              userId: userId,
              title: p.title || '无标题',
              // 导入内容同样要过净化：导出文件是用户可控的，此前原样入库会把 script/事件属性带进帖子
              content: sanitizeHtml(p.content || ''),
              categoryId: p.category || null,
              timestamp: p.timestamp || now,
              updatedAt: now,
              // 修复：likes 在 Post schema 中是 Number（此前传 [] 导致 CastError，导入全部失败）
              likes: 0,
              views: 0,
              visibility: p.visibility || 'public',
              tags: Array.isArray(p.tags) ? p.tags : [],
              images: Array.isArray(p.images)
                ? p.images.map(url => ({ url, type: 'image' }))
                : [],
              isEdited: false
            });
            await newPost.save();
            postIdMap[p.id] = newId;
            result.postsImported++;
          } catch (err) {
            logger.logError('导入帖子失败', { error: err.message, oldPostId: p.id });
            result.postsSkipped++;
          }
        }
      } else if (!want('posts')) {
        result.skippedTypes.push('posts');
      }

      // 收藏导入
      if (want('favorites') && Array.isArray(data.favorites) && data.favorites.length > 0) {
        const Favorite = require('../models/Favorite');
        const favoritesToImport = data.favorites.slice(0, IMPORT_LIMITS.favorites);
        result.favoritesSkipped += data.favorites.length - favoritesToImport.length;
        for (const f of favoritesToImport) {
          // 如果该帖子也导入了，用新 ID；否则跳过
          const mappedPostId = postIdMap[f.postId];
          if (!mappedPostId) {
            result.favoritesSkipped++;
            continue;
          }
          try {
            const existing = await Favorite.findOne({ userId, postId: mappedPostId });
            if (existing) {
              result.favoritesSkipped++;
              continue;
            }
            const fav = new Favorite({
              userId,
              postId: mappedPostId,
              tagId: f.tagId || null,
              createdAt: f.createdAt || new Date()
            });
            await fav.save();
            result.favoritesImported++;
          } catch (err) {
            if (err.code !== 11000) {
              logger.logError('导入收藏失败', { error: err.message });
            }
            result.favoritesSkipped++;
          }
        }
      } else if (!want('favorites')) {
        result.skippedTypes.push('favorites');
      }

      // 关注/粉丝导入：重建关注关系（followingId 为目标用户，只要目标用户存在即可）
      if (want('follows') && data.follows) {
        const Follow = require('../models/Follow');
        // 重建"我关注的用户"列表
        const rawFollowingIds = Array.isArray(data.follows.followingIds)
          ? data.follows.followingIds
          : [];
        const followingIds = rawFollowingIds.slice(0, IMPORT_LIMITS.follows);
        result.followsSkipped += rawFollowingIds.length - followingIds.length; // 超出配额的部分计入跳过
        for (const targetUserId of followingIds) {
          if (targetUserId === userId) continue; // 不能关注自己
          try {
            const existing = await Follow.findOne({ followerId: userId, followingId: targetUserId });
            if (existing) continue;
            const targetUser = await getUserById(targetUserId);
            // 目标账号必须存在且未被封禁（此前的文件可写入任意 userId，包括已封禁/不存在账号）
            if (!targetUser || targetUser.isActive === false) {
              result.followsSkipped++;
              continue;
            }
            const follow = new Follow({
              followerId: userId,
              followingId: targetUserId,
              createdAt: new Date()
            });
            await follow.save();
            result.followsImported++;
          } catch (err) {
            if (err.code !== 11000) {
              logger.logError('导入关注关系失败', { error: err.message });
            }
            result.followsSkipped++;
          }
        }
        // 粉丝（其他用户关注我）：不需要导入，粉丝是被动的
      } else if (!want('follows')) {
        result.skippedTypes.push('follows');
      }

      // 账号设置导入（除密码外）
      if (want('settings') && data.settings) {
        try {
          const allowedSettings = ['theme', 'notifications', 'privacy', 'signature'];
          const currentSettings = user.settings || {};
          for (const key of allowedSettings) {
            if (data.settings[key] !== undefined) {
              currentSettings[key] = data.settings[key];
            }
          }
          await updateUser(userId, { settings: currentSettings });
          result.settingsApplied = true;
        } catch (err) {
          logger.logError('导入设置失败', { error: err.message });
        }
      } else if (!want('settings')) {
        result.skippedTypes.push('settings');
      }

      // profile / messages / notifications 不可导入，跳过
      const nonImportable = ['profile', 'messages', 'notifications'];
      for (const t of nonImportable) {
        if (!result.skippedTypes.includes(t)) result.skippedTypes.push(t);
      }

      logger.logUserAction('用户导入个人数据', userId, user.username, {
        includedTypes: include,
        result,
        ip: req.ip
      });

      res.json(generateSuccessResponse({ data: result }, '数据导入完成'));
    } catch (error) {
      logger.logError('导入用户数据失败', { error: error.message, userId: req.user?.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // ==================== QQ 快捷登录 ====================

  /**
   * 获取 QQ 授权 URL（type=login 无需登录；type=bind 需登录）
   * GET /api/auth/qq/authorize-url?type=login
   * GET /api/auth/qq/authorize-url-bind （authenticateUser 中间件注入 req.user）
   */
  async getQqAuthorizeUrl(req, res) {
    try {
      if (!qqOAuth.isConfigured()) {
        return res.status(400).json(generateErrorResponse('QQ登录未配置，请联系管理员'));
      }
      // bind 专用路由强制绑定语义，不能靠 query 覆盖（否则登录态用户可能被诱导创建 login 会话）
      const isBindRoute = String(req.path || '').includes('authorize-url-bind');
      const type = (isBindRoute || req.query.type === 'bind') ? 'bind' : 'login';

      // 安全：本接口同时服务「登录」与「绑定」两种场景，登录场景必须匿名可用，
      // 因此路由无法整体加 authenticateUser；但绑定场景必须要求身份——
      // 若放行匿名 bind，session.userId 会缺失，回调里 updateUser(undefined, ...) 会退化成
      // findOneAndUpdate({})（Mongoose 会剔除值为 undefined 的查询路径），命中集合里的第一个
      // 用户（通常是最早注册者，很可能是管理员），从而把攻击者的 QQ openid 绑到受害者账号上，
      // 之后用 QQ 登录即可接管该账号。
      if (type === 'bind' && !req.user) {
        return res.status(401).json(generateErrorResponse('请先登录后再绑定QQ'));
      }

      const state = uuidv4();
      const session = { type };
      if (type === 'bind' && req.user) {
        session.userId = req.user.id;
      }
      await qqCache.set(state, session);
      // 浏览器绑定：除 state 外再下发 HttpOnly Cookie，回调/取结果时必须与 state 匹配，
      // 防止攻击者把自己的 state 通过登录 CSRF 塞给受害者（state fixation）
      const qqSecure = req.secure ||
        String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
      res.cookie('sf_qq_state', state, {
        httpOnly: true,
        sameSite: 'lax',
        secure: qqSecure,
        path: '/api/auth/qq',
        maxAge: 10 * 60 * 1000
      });
      const url = qqOAuth.getAuthorizeUrl(state);
      res.json(generateSuccessResponse({ url, state }, 'OK'));
    } catch (error) {
      logger.logError('获取QQ授权URL失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  /**
   * QQ 授权回调（QQ 服务器重定向到此处）
   * GET /api/auth/qq/callback?code=xxx&state=yyy
   * 处理结果写入会话，302 重定向到前端 qq-callback.html?state=yyy
   */
  async qqCallback(req, res) {
    const { code, state } = req.query;
    const failRedirect = (msg) => {
      const url = `/qq-callback.html?state=${encodeURIComponent(state || '')}&error=1&message=${encodeURIComponent(msg || 'QQ授权失败')}`;
      res.redirect(url);
    };

    try {
      if (!code || !state) return failRedirect('QQ授权参数缺失');
      const { parseCookies } = require('../middleware/jwtAuth');
      const boundState = parseCookies(req)['sf_qq_state'];
      if (!boundState || boundState !== state) {
        return failRedirect('QQ授权会话与当前浏览器不匹配，请重新发起登录');
      }
      const session = await qqCache.get(state);
      if (!session) return failRedirect('QQ授权会话已过期，请重新登录');

      let profile;
      try {
        profile = await qqOAuth.getQqProfile(code);
      } catch (e) {
        logger.logError('QQ授权回调获取用户信息失败', { error: e.message, state });
        return failRedirect(e.message || 'QQ授权失败');
      }

      // 该 openid 是否已注册
      const existing = await User.findOne({ qqOpenId: profile.openid }).lean();

      if (session.type === 'bind') {
        // ===== 绑定场景（需登录）=====
        // 纵深防御：即使会话被构造，也绝不接受缺失 userId 的绑定请求。
        // 见 getQqAuthorizeUrl 处注释 —— updateUser(undefined) 会命中任意用户。
        if (!session.userId) {
          return failRedirect('绑定会话无效，请重新登录后再试');
        }
        if (existing) {
          session.result = existing.id === session.userId
            ? { bound: true, same: true, nickname: profile.nickname, avatar: profile.avatar }
            : { bound: false, error: '该QQ已绑定其他账号' };
        } else {
          await updateUser(session.userId, { qqOpenId: profile.openid, avatar: profile.avatar || null });
          session.result = { bound: true, nickname: profile.nickname, avatar: profile.avatar };
        }
        await qqCache.set(state, session);
        return res.redirect(`/qq-callback.html?state=${encodeURIComponent(state)}`);
      }

      // ===== 登录场景 =====
      if (existing) {
        // 与密码登录保持同一账号状态校验：被封禁账号不得通过 QQ 登录获得会话
        const BannedUser = require('../models/BannedUser');
        if (await BannedUser.isUserBanned(existing.id)) {
          return failRedirect('该账号已被封禁，无法登录');
        }
        if (existing.isActive === false) {
          await updateUser(existing.id, { isActive: true });
          existing.isActive = true;
        }
        // 已有账号：构建登录响应
        const payload = await buildAuthPayload(existing, req, res);
        session.profile = profile;
        session.result = { needProfile: false, ...payload.responseData };
        session.tokens = payload.tokens; // 暂存令牌，供 getQqResult 下发 Cookie（响应体不下发）
      } else {
        // 新用户：预注册，前端补全资料
        session.profile = profile;
        session.result = { needProfile: true };
      }
      await qqCache.set(state, session);
      return res.redirect(`/qq-callback.html?state=${encodeURIComponent(state)}`);
    } catch (error) {
      logger.logError('QQ授权回调失败', { error: error.message, state });
      return failRedirect('QQ授权处理失败');
    }
  },

  /**
   * 前端取 QQ 授权结果（state 为凭证，会话 TTL 10 分钟兜底）
   * GET /api/auth/qq/result?state=xxx
   */
  async getQqResult(req, res) {
    try {
      const { state } = req.query;
      if (!state) return res.status(400).json(generateErrorResponse('参数缺失'));
      const { parseCookies } = require('../middleware/jwtAuth');
      const boundState = parseCookies(req)['sf_qq_state'];
      if (!boundState || boundState !== state) {
        return res.status(403).json(generateErrorResponse('QQ授权会话与当前浏览器不匹配，请重新发起登录'));
      }
      const session = await qqCache.get(state);
      if (!session) return res.status(404).json(generateErrorResponse('QQ授权会话已过期，请重新登录'));
      // 一次性凭证：读取即消费。state 会出现在 302 跳转 URL 里（浏览器历史 / Referer 可泄露），
      // 不消费的话 10 分钟内可被重放换取登录 Cookie。（qqCache 只提供 del，此前调用不存在的 delete 会 500）
      await qqCache.del(state);
      res.clearCookie('sf_qq_state', { path: '/api/auth/qq' });
      const profile = session.profile || {};

      // QQ 登录成功时同样下发 HttpOnly Cookie（前端从这个接口拿结果，是浏览器侧的主路径）
      // 令牌存放在 session.tokens，不放进响应体（浏览器侧不下发明文令牌）
      if (session.type === 'login' && session.tokens) {
        const { setAuthCookies } = require('../middleware/jwtAuth');
        setAuthCookies(req, res, session.tokens);
      }

      res.json(generateSuccessResponse({
        type: session.type,
        result: session.result || null,
        prefill: profile.nickname ? {
          nickname: profile.nickname,
          avatar: profile.avatar || '',
          gender: profile.gender || ''
        } : null,
        state
      }, 'OK'));
    } catch (error) {
      logger.logError('获取QQ授权结果失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  /**
   * QQ 新用户补全资料并注册（学校/班级/入学年份等手动设置）
   * POST /api/auth/qq/complete-profile
   * body: { state, username, school, enrollmentYear, className, birthday?, gender? }
   */
  async qqCompleteProfile(req, res) {
    try {
      const { state, username, school, enrollmentYear, className, birthday, gender } = req.body;
      if (!state) return res.status(400).json(generateErrorResponse('参数缺失'));
      const session = await qqCache.get(state);
      if (!session || !session.profile || !session.profile.openid) {
        return res.status(400).json(generateErrorResponse('QQ授权会话已过期，请重新登录'));
      }
      const profile = session.profile;

      // 防重复：openid 可能已被注册（如另一浏览器同时完成补全）
      if (await User.findOne({ qqOpenId: profile.openid })) {
        return res.status(400).json(generateErrorResponse('该QQ已绑定账号，请直接登录'));
      }

      if (!username || !username.trim()) return res.status(400).json(generateErrorResponse('用户名不能为空'));
      if (!school || !school.trim()) return res.status(400).json(generateErrorResponse('学校不能为空'));
      if (!className || !className.trim()) return res.status(400).json(generateErrorResponse('班级不能为空'));

      // 字符集强校验（QQ 注册是与邮箱注册并列的用户创建入口，同样必须过这一层）
      if (!isValidUsername(username.trim())) {
        return res.status(400).json(generateErrorResponse('用户名格式不正确：2-20位中文、字母、数字或下划线'));
      }
      if (!isValidSchoolName(school)) {
        return res.status(400).json(generateErrorResponse('学校名称格式不正确：2-50个字符，不能包含 < > " \' ` \\ 等特殊字符'));
      }
      if (!isValidClassName(className)) {
        return res.status(400).json(generateErrorResponse('班级格式不正确：1-30个字符，不能包含 < > " \' ` \\ 等特殊字符'));
      }

      // 用户名冲突加后缀
      let finalUsername = username.trim();
      let suffix = 1;
      while (await isUsernameExists(finalUsername)) {
        finalUsername = `${username.trim()}_${suffix++}`;
      }

      const year = enrollmentYear ? (parseInt(enrollmentYear, 10) || new Date().getFullYear()) : new Date().getFullYear();
      const currentGrade = calculateCurrentGrade(year);
      // openid 为 32 位十六进制，取末 10 位生成占位 QQ/邮箱（唯一；用户可后续在设置中修改）
      const openidSuffix = profile.openid.slice(-10);

      const newUser = {
        id: uuidv4(),
        qq: `q${openidSuffix}`,
        qqOpenId: profile.openid,
        username: finalUsername,
        email: `qq${openidSuffix}@qq-oauth.local`,
        password: require('crypto').randomBytes(16).toString('hex'), // 随机密码，QQ用户通过QQ登录
        passwordChangedAt: new Date(),
        school: school.trim(),
        enrollmentYear: year,
        className: className.trim(),
        grade: currentGrade,
        birthday: birthday || null,
        gender: gender || profile.gender || '',
        avatar: profile.avatar || null,
        createdAt: new Date().toISOString(),
        lastLogin: null,
        postCount: 0,
        commentCount: 0,
        isActive: true,
        settings: {},
        loginDevices: []
      };

      const created = await createUser(newUser);
      await qqCache.del(state); // 一次性消费

      // 构建登录响应
      const payload = await buildAuthPayload(created, req, res);
      res.json(generateSuccessResponse(payload.responseData, '注册成功'));
    } catch (error) {
      logger.logError('QQ补全资料注册失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  /**
   * 解绑 QQ（QQ 快捷注册占位账号禁止解绑，否则无法登录）
   * POST /api/auth/qq/unbind （authenticateUser）
   */
  async unbindQq(req, res) {
    try {
      const userId = req.user.id;
      const user = await getUserById(userId);
      if (!user) return res.status(404).json(generateErrorResponse('用户不存在'));
      if (!user.qqOpenId) return res.status(400).json(generateErrorResponse('当前账号未绑定QQ'));
      // q 开头 + 10 位 hex 为占位号，解绑后无法登录
      if (typeof user.qq === 'string' && /^q[a-f0-9]{10}$/.test(user.qq)) {
        return res.status(400).json(generateErrorResponse('该账号为QQ快捷注册，解绑后将无法登录，暂不支持解绑'));
      }
      await updateUser(userId, { qqOpenId: null });
      res.json(generateSuccessResponse({}, 'QQ解绑成功'));
    } catch (error) {
      logger.logError('QQ解绑失败', { error: error.message, userId: req.user.id });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  /**
   * 查询 QQ 绑定状态（设置页用）
   * GET /api/auth/qq/bind-status （authenticateUser）
   */
  async getQqBindStatus(req, res) {
    try {
      const user = await getUserById(req.user.id);
      if (!user) return res.status(404).json(generateErrorResponse('用户不存在'));
      res.json(generateSuccessResponse({
        qqBound: !!user.qqOpenId,
        qqPlaceholder: !!(typeof user.qq === 'string' && /^q[a-f0-9]{10}$/.test(user.qq)),
        configured: qqOAuth.isConfigured()
      }, 'OK'));
    } catch (error) {
      logger.logError('查询QQ绑定状态失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  /**
   * QQ 登录配置状态（登录页判断是否显示按钮）
   * GET /api/auth/qq/status
   */
  async getQqStatus(req, res) {
    try {
      res.json(generateSuccessResponse({ configured: qqOAuth.isConfigured() }, 'OK'));
    } catch (error) {
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  }
};

// 辅助函数：根据时间范围过滤帖子
function filterPostsByTimeRange(posts, range, isSelf) {
  // 如果是自己查看，显示所有帖子
  if (isSelf) {
    return posts;
  }
  
  const now = new Date();
  let cutoffDate;
  
  switch (range) {
    case '3days':
      cutoffDate = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      break;
    case '7days':
      cutoffDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    case '1month':
      cutoffDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      break;
    case '6months':
      cutoffDate = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
      break;
    case '1year':
      cutoffDate = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
      break;
    case 'all':
    default:
      return posts;
  }
  
  return posts.filter(post => new Date(post.timestamp) >= cutoffDate);
}

// 辅助函数：根据帖子可见性过滤帖子
function filterPostsByVisibility(posts, authorId, viewerId, isFollower) {
  return posts.filter(post => {
    const visibility = post.visibility || 'public';
    
    // 公开帖子：所有人可见
    if (visibility === 'public') {
      return true;
    }
    
    // 仅自己可见：只有作者可见
    if (visibility === 'self') {
      return viewerId === authorId;
    }
    
    // 仅粉丝可见：粉丝和作者可见
    if (visibility === 'followers') {
      return viewerId === authorId || isFollower;
    }
    
    return true;
  });
}

// 辅助函数：根据身份与隐私设置过滤用户信息
// 安全规则（2026-08-10 渗透测试修复：修复 IDOR / PII 过度暴露）：
// - 本人 / 管理员：返回完整档案（仍剔除 password / qqOpenId 等内部字段）
// - 其他用户：仅返回公开白名单字段（id/username/avatar/school/grade/
//   enrollmentYear/className/postCount/commentCount/createdAt/isAdmin）+
//   settings.signature + 用户通过隐私设置显式公开的 gender/birthday
//   （profileVisibility 设为 public 或 followers 且查看者是粉丝）；
//   email / qq / loginDevices / lastLogin / settings(除 signature) /
//   qqOpenId 等敏感字段一律不下发
function filterUserInfoByPrivacy(user, isSelf, isFollower, isAdminViewer) {
  // 内部字段永远不出接口
  const { password, qqOpenId, ...safeUser } = user;

  // 本人或管理员：显示完整档案
  if (isSelf || isAdminViewer) {
    return safeUser;
  }

  const profileVisibility = user.settings?.privacy?.profileVisibility || {};

  // 字段是否可见：仅显式设置为 public 或（followers 且查看者是粉丝）
  // defaultVisibility：未设置时的默认值（school/joinDate/signature 维持原有“公开”默认；
  // gender/birthday/lastLogin 维持原有“不公开”默认），用户显式设置后以设置为准。
  const isFieldVisible = (field, defaultVisibility = 'self') => {
    const visibility = profileVisibility[field] ?? defaultVisibility;
    if (visibility === 'public') return true;
    if (visibility === 'followers') return isFollower;
    return false; // self / 未设置且默认不公开
  };

  // 固定公开字段（不含学校/年级/班级等受隐私设置控制的字段）
  const filteredUser = {};
  for (const field of ['id', 'username', 'avatar', 'postCount', 'commentCount', 'isAdmin']) {
    if (safeUser[field] !== undefined) {
      filteredUser[field] = safeUser[field];
    }
  }

  // 隐私设置控制字段：此前 school/grade/enrollmentYear/className/createdAt 被硬编码为公开，
  // 设置页的 visibility-school / visibility-joinDate 实际不生效。
  const gatedFields = {
    school: ['school', 'grade', 'enrollmentYear', 'className'],
    joinDate: ['createdAt'],
    lastLogin: ['lastLogin']
  };
  for (const [setting, fields] of Object.entries(gatedFields)) {
    const defaultVisibility = setting === 'lastLogin' ? 'self' : 'public';
    if (!isFieldVisible(setting, defaultVisibility)) continue;
    for (const field of fields) {
      if (safeUser[field] !== undefined) filteredUser[field] = safeUser[field];
    }
  }

  // 签名（前端从 settings.signature 读取，保持结构；self/followers 设置生效）
  filteredUser.settings = {
    signature: isFieldVisible('signature', 'public') ? (safeUser.settings?.signature || '') : ''
  };

  // 用户显式设置的可选字段（默认不公开）
  if (isFieldVisible('gender') && safeUser.gender) {
    filteredUser.gender = safeUser.gender;
  }
  if (isFieldVisible('birthday') && safeUser.birthday) {
    filteredUser.birthday = safeUser.birthday;
  }

  return filteredUser;
}

/**
 * 7 段数码管字形（局部坐标 10×20）
 * 用途：把验证码数字画成线段路径，而不是写成 <text> —— 否则响应体里就是明文答案，
 * 任何能发起请求的脚本（或直接抓包的机器人）都能读懂，验证码形同虚设。
 */
const CAPTCHA_SEGMENTS = {
  a: [[1, 0], [9, 0]],
  b: [[9, 0], [9, 10]],
  c: [[9, 10], [9, 20]],
  d: [[1, 20], [9, 20]],
  e: [[1, 10], [1, 20]],
  f: [[1, 0], [1, 10]],
  g: [[1, 10], [9, 10]]
};
const CAPTCHA_DIGIT_SEGMENTS = {
  '0': 'abcdef', '1': 'bc', '2': 'abged', '3': 'abgcd', '4': 'fgbc',
  '5': 'afgcd', '6': 'afgecd', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg'
};

/**
 * 生成验证码 SVG 图片
 * 随机 4 位数字，逐位以线段路径绘制（响应体中不含明文字符），带干扰曲线和噪点
 */
function generateCaptchaSvg(code) {
  const width = 150;
  const height = 52;
  // 坐标统一保留 2 位小数：默认的 17 位浮点串不仅让响应体膨胀数倍，
  // 还会让「响应体不得包含 4 位明文答案」这类断言随机误报（随机小数里巧合出现 4 连数字）
  const r2 = (n) => Math.round(n * 100) / 100;

  // 为每个字符生成随机位置、旋转、倾斜和大小变化
  const chars = code.split('').map((char, i) => {
    const x = 22 + i * 30;
    const y = r2(10 + Math.random() * 10 - 5);
    const rotate = r2(Math.random() * 40 - 20);       // ±20度旋转
    const skewX = r2(Math.random() * 16 - 8);         // 水平倾斜 ±8度
    const scale = r2(1.1 + Math.random() * 0.35);     // 笔画大小随机
    const r = Math.floor(Math.random() * 80);
    const g = Math.floor(Math.random() * 80);
    const b = Math.floor(Math.random() * 80 + 40);
    const segments = CAPTCHA_DIGIT_SEGMENTS[char] || '';
    const pathData = segments.split('').map(s => {
      const [[x1, y1], [x2, y2]] = CAPTCHA_SEGMENTS[s];
      return `M${x1},${y1} L${x2},${y2}`;
    }).join(' ');
    return `<g transform="translate(${x},${y}) rotate(${rotate}) skewX(${skewX}) scale(${scale})">` +
      `<path d="${pathData}" stroke="rgb(${r},${g},${b})" stroke-width="2.6" ` +
      `stroke-linecap="round" fill="none"/></g>`;
  }).join('');

  // 生成贝塞尔曲线干扰线（比直线更难被 OCR 过滤）
  const curves = Array.from({ length: 3 }, () => {
    const x1 = r2(Math.random() * width * 0.3);
    const y1 = r2(Math.random() * height);
    const cx1 = r2(Math.random() * width * 0.5 + width * 0.2);
    const cy1 = r2(Math.random() * height);
    const cx2 = r2(Math.random() * width * 0.5 + width * 0.4);
    const cy2 = r2(Math.random() * height);
    const x2 = r2(width - Math.random() * width * 0.3);
    const y2 = r2(Math.random() * height);
    const r = Math.floor(Math.random() * 150 + 100);
    const g = Math.floor(Math.random() * 150 + 100);
    const b = Math.floor(Math.random() * 150 + 100);
    return `<path d="M${x1},${y1} C${cx1},${cy1} ${cx2},${cy2} ${x2},${y2}" stroke="rgba(${r},${g},${b},0.5)" stroke-width="1.5" fill="none"/>`;
  }).join('');

  // 生成直线干扰线
  const lines = Array.from({ length: 3 }, () => {
    const x1 = r2(Math.random() * width);
    const y1 = r2(Math.random() * height);
    const x2 = r2(Math.random() * width);
    const y2 = r2(Math.random() * height);
    const r = Math.floor(Math.random() * 150 + 100);
    const g = Math.floor(Math.random() * 150 + 100);
    const b = Math.floor(Math.random() * 150 + 100);
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="rgba(${r},${g},${b},0.4)" stroke-width="1"/>`;
  }).join('');

  // 生成圆形噪点
  const dots = Array.from({ length: 80 }, () => {
    const x = r2(Math.random() * width);
    const y = r2(Math.random() * height);
    const r = Math.floor(Math.random() * 200);
    const g = Math.floor(Math.random() * 200);
    const b = Math.floor(Math.random() * 200);
    const radius = r2(0.5 + Math.random() * 1.5);
    return `<circle cx="${x}" cy="${y}" r="${radius}" fill="rgba(${r},${g},${b},0.6)"/>`;
  }).join('');

  // 生成不规则色块噪点（小矩形 + 小线段，覆盖在字符上方）
  const blocks = Array.from({ length: 30 }, () => {
    const x = r2(Math.random() * width);
    const y = r2(Math.random() * height);
    const w = r2(2 + Math.random() * 6);
    const h = r2(1 + Math.random() * 3);
    const rotate = r2(Math.random() * 180);
    const r = Math.floor(Math.random() * 200);
    const g = Math.floor(Math.random() * 200);
    const b = Math.floor(Math.random() * 200);
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgba(${r},${g},${b},0.35)" transform="rotate(${rotate},${r2(x + w / 2)},${r2(y + h / 2)})"/>`;
  }).join('');

  // 渲染顺序：背景 → 字符 → 干扰元素（字符被干扰覆盖，增加识别难度）
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#f0f0f0" rx="4"/>${chars}${curves}${lines}${dots}${blocks}</svg>`;
}

/**
 * 构建登录成功响应（JWT 签发 + 新设备检测 + 站内/邮件提醒）——QQ 登录复用
 * 与 login 控制器逻辑一致，返回 { responseData }
 */
async function buildAuthPayload(user, req, res) {
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
                   req.headers['x-real-ip'] ||
                   req.connection?.remoteAddress ||
                   req.socket?.remoteAddress ||
                   req.ip;

  const {
    generateAccessToken,
    generateRefreshToken,
    generateAdminToken,
    setAuthCookies,
    isApiClient
  } = require('../middleware/jwtAuth');

  // 管理员判定（role 优先，其次 UUID 白名单；不再使用可被改绑的 qq 判据）
  const isAdmin = isAdminUser(user);

  const accessToken = generateAccessToken(user.id, { username: user.username, qq: user.qq });
  const refreshToken = generateRefreshToken(user.id);
  let adminToken = null;
  if (isAdmin) adminToken = generateAdminToken(user.id, { username: user.username, qq: user.qq });

  // 下发 HttpOnly Cookie（QQ 登录/注册同样走 Cookie 主通道）
  if (res) setAuthCookies(req, res, { accessToken, refreshToken, adminToken });

  // 新设备登录检测
  const uaInfo = parseUserAgent(req.headers['user-agent']);
  const isMobile = /移动/.test(uaInfo.device);
  const deviceFingerprint = [uaInfo.source, uaInfo.browser, uaInfo.os, isMobile ? 'mobile' : 'desktop'].join('|');
  const nowIso = new Date().toISOString();
  let loginDevices = user.loginDevices || [];
  const existingDevice = loginDevices.find(d => d && d.fingerprint === deviceFingerprint);
  const isNewDevice = !existingDevice;

  const deviceRecord = {
    fingerprint: deviceFingerprint,
    source: uaInfo.source,
    browser: uaInfo.browser,
    os: uaInfo.os,
    device: uaInfo.device,
    ip: clientIp,
    lastLoginAt: nowIso,
    count: (existingDevice ? existingDevice.count || 0 : 0) + 1
  };
  loginDevices = loginDevices.filter(d => d && d.fingerprint !== deviceFingerprint);
  loginDevices.unshift(deviceRecord);
  loginDevices = loginDevices.slice(0, 10);

  const currentGrade = calculateCurrentGrade(user.enrollmentYear);
  await updateUser(user.id, { lastLogin: nowIso, grade: currentGrade, loginDevices });

  // 新设备：站内消息 + 邮件提醒
  if (isNewDevice) {
    const deviceNotice = `检测到新设备登录：${uaInfo.device || '未知设备'}\n`
      + `系统：${uaInfo.os || '未知'}\n`
      + `IP：${clientIp}\n`
      + `时间：${new Date().toLocaleString('zh-CN', { hour12: false })}\n\n`
      + '如非本人操作，请尽快修改密码保护账号安全';
    try {
      await createNotification({
        id: uuidv4(),
        userId: user.id,
        target: 'user',
        type: 'system',
        systemType: 'new_device',
        title: '新设备登录提醒',
        message: deviceNotice,
        timestamp: nowIso,
        read: false
      });
    } catch (e) {
      logger.logError('创建新设备登录通知失败', { error: e.message, userId: user.id });
    }
    // 占位邮箱（QQ快捷注册用户未绑定真实邮箱）不发送邮件，避免退信打扰发件人
    if (user.email && !user.email.endsWith('@qq-oauth.local')) {
      sendNewDeviceLoginEmail(user.email, {
        device: uaInfo.device,
        os: uaInfo.os,
        ip: clientIp,
        time: new Date().toLocaleString('zh-CN', { hour12: false })
      });
    }
  }

  user.lastLogin = nowIso;
  user.grade = currentGrade;
  user.loginDevices = loginDevices;

  logger.logUserAction('QQ快捷登录', user.id, user.username, { isAdmin, ip: clientIp });
  logger.logSecurityEvent('qq_login_success', { userId: user.id, username: user.username, isAdmin, ip: clientIp });

  // 兼容 Mongoose document 与 lean 对象
  const { password: _, _id, __v, ...safeUser } = user.toObject ? user.toObject() : { ...user };
  await userCache.set(user.id, safeUser);

  const responseData = {
    user: safeUser,
    isAdmin,
    isNewDevice,
    device: isNewDevice ? {
      source: uaInfo.source,
      browser: uaInfo.browser,
      os: uaInfo.os,
      device: uaInfo.device,
      ip: clientIp,
      time: nowIso
    } : null
  };
  // 令牌仅返回给原生客户端；浏览器（含 QQ 登录页）只走 HttpOnly Cookie
  if (isApiClient(req)) {
    responseData.token = accessToken;
    responseData.refreshToken = refreshToken;
    if (isAdmin) responseData.adminToken = adminToken;
  }

  // tokens 单独返回：QQ 回调把令牌暂存服务端会话，供 getQqResult 下发 Cookie
  return { responseData, tokens: { accessToken, refreshToken, adminToken } };
}

module.exports = userController;
