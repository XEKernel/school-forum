/**
 * 扫码登录
 *
 * 流程：
 *  1. 网页端 POST /auth/qr-login/create 获取 { id, secret, qrDataUrl }
 *     └ 二维码内容指向 /qr-login.html?id=<id>（不含 secret）
 *  2. App 已登录用户扫描二维码 → POST /auth/qr-login/:id/scan（记录扫码者）
 *  3. 用户在 App 上确认 → POST /auth/qr-login/:id/confirm（绑定 userId）
 *  4. 网页端轮询 /auth/qr-login/:id/status 直到 confirmed，
 *     再用 secret 调用 POST /auth/qr-login/:id/exchange 换取令牌
 *
 * 安全：二维码只含 id；secret 仅回给发起登录的浏览器，且换票后会话立即作废。
 */
const crypto = require('crypto');
const QRCode = require('qrcode');
const QrLogin = require('../models/QrLogin');
const { User } = require('../models');
const { getUserById, updateUser } = require('../utils/dataUtils');
const { generateErrorResponse, generateSuccessResponse, isAdminUser } = require('../utils/validationUtils');
const {
  generateAccessToken,
  generateRefreshToken,
  generateAdminToken,
  setAuthCookies,
  isApiClient,
  extractToken
} = require('../middleware/jwtAuth');
const logger = require('../utils/logger');

const QR_TTL_MS = 5 * 60 * 1000;

function baseUrl(req) {
  const configured = (process.env.PUBLIC_URL || process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return `${req.protocol}://${req.get('host')}`;
}

function expired(session) {
  return !session || (session.expiresAt && session.expiresAt.getTime() < Date.now());
}

const qrLoginController = {
  // 1) 创建二维码会话
  async create(req, res) {
    try {
      const id = crypto.randomBytes(18).toString('base64url');
      const secret = crypto.randomBytes(24).toString('hex');
      const expiresAt = new Date(Date.now() + QR_TTL_MS);

      await QrLogin.create({ id, secret, status: 'pending', expiresAt });

      const url = `${baseUrl(req)}/qr-login.html?id=${encodeURIComponent(id)}`;
      const qrDataUrl = await QRCode.toDataURL(url, {
        width: 280,
        margin: 1,
        errorCorrectionLevel: 'M'
      });

      logger.logInfo('创建扫码登录会话', { qrId: id });
      res.json(generateSuccessResponse({
        id,
        secret,
        url,
        qrDataUrl,
        expiresIn: Math.floor(QR_TTL_MS / 1000)
      }, '二维码已生成'));
    } catch (error) {
      logger.logError('创建扫码登录会话失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 2) 网页端轮询状态
  async status(req, res) {
    try {
      const session = await QrLogin.findOne({ id: req.params.id }).lean();
      if (!session) {
        return res.status(404).json(generateErrorResponse('二维码已失效，请刷新'));
      }
      let st = session.status;
      if (st === 'pending' || st === 'scanned') {
        if (expired(session)) st = 'expired';
      }
      const data = { status: st };
      if (st === 'scanned' || st === 'confirmed') {
        data.scannerName = session.scannedByName || null;
      }
      res.json(generateSuccessResponse(data));
    } catch (error) {
      logger.logError('查询扫码登录状态失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 3) App 扫码（需已登录）：标记为已扫描
  async scan(req, res) {
    try {
      const session = await QrLogin.findOne({ id: req.params.id });
      if (!session) {
        return res.status(404).json(generateErrorResponse('二维码已失效'));
      }
      if (expired(session)) {
        return res.status(400).json(generateErrorResponse('二维码已过期，请刷新后重试'));
      }
      if (session.status === 'cancelled' || session.status === 'consumed') {
        return res.status(400).json(generateErrorResponse('该二维码已失效'));
      }

      const user = await getUserById(req.user.id);
      if (!user) {
        return res.status(401).json(generateErrorResponse('用户不存在'));
      }

      if (session.status === 'pending') {
        session.status = 'scanned';
        session.scannedById = user.id;
        session.scannedByName = user.username;
        session.scannedAt = new Date();
        await session.save();
      } else if (session.status === 'confirmed' && session.userId !== user.id) {
        return res.status(409).json(generateErrorResponse('该二维码已被其他账号确认'));
      }

      res.json(generateSuccessResponse({
        status: session.status,
        scannerName: session.scannedByName || user.username
      }, '扫码成功'));
    } catch (error) {
      logger.logError('扫码确认失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 4) App 确认登录（需已登录）
  async confirm(req, res) {
    try {
      const session = await QrLogin.findOne({ id: req.params.id });
      if (!session) {
        return res.status(404).json(generateErrorResponse('二维码已失效'));
      }
      if (expired(session)) {
        return res.status(400).json(generateErrorResponse('二维码已过期，请刷新后重试'));
      }
      if (session.status === 'cancelled' || session.status === 'consumed') {
        return res.status(400).json(generateErrorResponse('该二维码已失效'));
      }

      const user = await User.findOne({ id: req.user.id }).lean();
      if (!user) {
        return res.status(401).json(generateErrorResponse('用户不存在'));
      }
      if (user.isActive === false) {
        return res.status(403).json(generateErrorResponse('该账号已被封禁'));
      }

      if (session.status === 'confirmed' && session.userId !== user.id) {
        return res.status(409).json(generateErrorResponse('该二维码已被其他账号确认'));
      }

      session.status = 'confirmed';
      session.userId = user.id;
      if (!session.scannedById) session.scannedById = user.id;
      if (!session.scannedByName) session.scannedByName = user.username;
      if (!session.scannedAt) session.scannedAt = new Date();
      session.confirmedAt = new Date();
      await session.save();

      logger.logSecurityEvent('扫码登录已确认', { qrId: session.id, userId: user.id });
      res.json(generateSuccessResponse({ status: 'confirmed' }, '已确认登录'));
    } catch (error) {
      logger.logError('确认扫码登录失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 5) 取消（App 侧取消，或网页端凭 secret 取消）
  async cancel(req, res) {
    try {
      const session = await QrLogin.findOne({ id: req.params.id });
      if (!session) {
        return res.status(404).json(generateErrorResponse('二维码已失效'));
      }
      const providedSecret = req.body && req.body.secret;
      const hasUser = !!(req.user && req.user.id);
      const secretOk = providedSecret && providedSecret === session.secret;
      if (!secretOk && !hasUser) {
        return res.status(403).json(generateErrorResponse('无权取消该登录'));
      }
      if (session.status === 'consumed') {
        return res.status(400).json(generateErrorResponse('该二维码已使用'));
      }
      session.status = 'cancelled';
      await session.save();
      res.json(generateSuccessResponse({ status: 'cancelled' }, '已取消扫码登录'));
    } catch (error) {
      logger.logError('取消扫码登录失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 6) 网页端用 secret 换取登录令牌（一次性）
  async exchange(req, res) {
    try {
      const { secret } = req.body || {};
      const session = await QrLogin.findOne({ id: req.params.id });
      if (!session || !secret || session.secret !== secret) {
        return res.status(401).json(generateErrorResponse('二维码已失效，请重新获取'));
      }
      if (session.status !== 'confirmed') {
        if (expired(session)) {
          return res.status(400).json(generateErrorResponse('二维码已过期，请刷新'));
        }
        return res.status(400).json(generateErrorResponse('尚未确认登录'));
      }
      if (expired(session)) {
        return res.status(400).json(generateErrorResponse('二维码已过期，请刷新'));
      }

      // 原子消费：并发换取只有一个成功
      const consumed = await QrLogin.findOneAndUpdate(
        { id: session.id, status: 'confirmed' },
        { $set: { status: 'consumed', consumedAt: new Date() } },
        { returnDocument: 'before' }
      );
      if (!consumed) {
        return res.status(400).json(generateErrorResponse('二维码已使用，请重新获取'));
      }

      const user = await User.findOne({ id: session.userId }).lean();
      if (!user) {
        return res.status(401).json(generateErrorResponse('用户不存在'));
      }
      if (user.isActive === false) {
        return res.status(403).json(generateErrorResponse('该账号已被封禁'));
      }

      const accessToken = generateAccessToken(user.id, { username: user.username, qq: user.qq });
      const refreshToken = generateRefreshToken(user.id);
      const isAdmin = isAdminUser(user);
      let adminToken = null;
      if (isAdmin) {
        adminToken = generateAdminToken(user.id, { username: user.username, qq: user.qq });
      }

      const nowIso = new Date().toISOString();
      await updateUser(user.id, { lastLogin: nowIso });

      const { password: _p, _id, __v, ...safeUser } = user;
      safeUser.lastLogin = nowIso;

      setAuthCookies(req, res, { accessToken, refreshToken, adminToken });

      const responseData = {
        user: safeUser,
        isAdmin,
        isNewDevice: false,
        device: null
      };
      if (isApiClient(req)) {
        responseData.token = accessToken;
        responseData.refreshToken = refreshToken;
        if (isAdmin) responseData.adminToken = adminToken;
      }

      logger.logUserAction('扫码登录', user.id, user.username, { qrId: session.id });
      res.json(generateSuccessResponse(responseData, '扫码登录成功'));
    } catch (error) {
      logger.logError('换票失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  }
};

module.exports = qrLoginController;
