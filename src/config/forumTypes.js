/**
 * 论坛类型预设
 *
 * 不同论坛类型使用不同的用户资料字段与默认栏目：
 *  - campus（校园论坛）：沿用 User 顶层 school / enrollmentYear / className 字段
 *  - tech（技术论坛） / community（综合社区）：额外资料存于 User.profileExtra（动态字段）
 *
 * 切换论坛类型前必须备份全量数据（由 forumTypeController 负责）。
 */
const FORUM_TYPES = {
  campus: {
    id: 'campus',
    name: '校园论坛',
    description: '面向学校师生的校园交流社区。用户资料包含学校、入学年份、班级等校园信息，并按入学年份自动计算年级。',
    siteName: '校园论坛',
    tagline: '校园交流社区',
    icon: 'fa-graduation-cap',
    // legacy: true 表示该字段落在 User 顶层列（历史数据结构，保持兼容）
    profileFields: [
      { key: 'school', label: '学校名称', type: 'school', required: true, legacy: true },
      { key: 'enrollmentYear', label: '入学年份', type: 'enrollmentYear', required: true, legacy: true },
      { key: 'className', label: '班级', type: 'className', required: true, legacy: true }
    ],
    defaultCategories: [
      { name: '学习交流', description: '课程讨论与学习资料分享', icon: 'fa-book', color: '#2b6cb0' },
      { name: '校园生活', description: '校园日常与活动', icon: 'fa-leaf', color: '#2f9e44' },
      { name: '社团活动', description: '社团招新与活动信息', icon: 'fa-users', color: '#d9480f' },
      { name: '失物招领', description: '发布寻物启事与招领信息', icon: 'fa-search', color: '#6741d9' },
      { name: '二手市场', description: '闲置物品交易与转让', icon: 'fa-shopping-bag', color: '#0b7285' }
    ]
  },
  tech: {
    id: 'tech',
    name: '技术论坛',
    description: '面向开发者与技术爱好者的交流社区。用户资料包含职业角色、技术栈与所属组织，不收集学校信息。',
    siteName: '技术论坛',
    tagline: '技术交流与工程实践',
    icon: 'fa-code',
    profileFields: [
      { key: 'role', label: '职业角色', type: 'text', required: false, placeholder: '如：后端开发 / 前端 / 学生' },
      { key: 'techStack', label: '技术栈', type: 'text', required: false, placeholder: '如：Node.js, Go, Rust' },
      { key: 'organization', label: '公司 / 组织', type: 'text', required: false, placeholder: '可选' }
    ],
    defaultCategories: [
      { name: '技术问答', description: '开发问题求助与解答', icon: 'fa-circle-question', color: '#2b6cb0' },
      { name: '工程实践', description: '项目经验与踩坑记录', icon: 'fa-wrench', color: '#0b7285' },
      { name: '开源分享', description: '开源项目推荐与协作', icon: 'fa-code-branch', color: '#2f9e44' },
      { name: '架构设计', description: '系统设计与技术选型', icon: 'fa-sitemap', color: '#6741d9' },
      { name: '职业发展', description: '求职面试与职业规划', icon: 'fa-briefcase', color: '#d9480f' }
    ]
  },
  community: {
    id: 'community',
    name: '综合社区',
    description: '面向普通用户的综合讨论社区。用户资料包含所在城市与兴趣标签，不收集学校信息。',
    siteName: '综合社区',
    tagline: '分享生活的交流社区',
    icon: 'fa-comments',
    profileFields: [
      { key: 'city', label: '所在城市', type: 'text', required: false, placeholder: '如：北京' },
      { key: 'interests', label: '兴趣标签', type: 'text', required: false, placeholder: '如：摄影、旅行、阅读' }
    ],
    defaultCategories: [
      { name: '闲聊灌水', description: '轻松的日常话题', icon: 'fa-mug-hot', color: '#2b6cb0' },
      { name: '生活分享', description: '生活记录与经验', icon: 'fa-camera', color: '#2f9e44' },
      { name: '兴趣爱好', description: '摄影、运动、阅读等', icon: 'fa-heart', color: '#d6336c' },
      { name: '求助问答', description: '生活问题求助', icon: 'fa-circle-question', color: '#f08c00' },
      { name: '公告建议', description: '社区公告与意见反馈', icon: 'fa-bullhorn', color: '#6741d9' }
    ]
  }
};

const DEFAULT_FORUM_TYPE = 'campus';

function isValidForumType(type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(FORUM_TYPES, type);
}

function getForumTypePreset(type) {
  return isValidForumType(type) ? FORUM_TYPES[type] : FORUM_TYPES[DEFAULT_FORUM_TYPE];
}

/**
 * 解析初始/当前论坛类型：环境变量 FORUM_TYPE 仅作为配置缺失时的初始值
 */
function getInitialForumType() {
  const envType = (process.env.FORUM_TYPE || '').trim().toLowerCase();
  return isValidForumType(envType) ? envType : DEFAULT_FORUM_TYPE;
}

/**
 * 对外暴露的论坛类型描述（供公开配置接口返回给前端）
 */
function describeForumType(type, siteNameOverride) {
  const preset = getForumTypePreset(type);
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    siteName: siteNameOverride || preset.siteName,
    tagline: preset.tagline,
    icon: preset.icon,
    isCampus: preset.id === 'campus',
    profileFields: preset.profileFields.map(f => ({
      key: f.key,
      label: f.label,
      type: f.type,
      required: !!f.required,
      placeholder: f.placeholder || '',
      legacy: !!f.legacy
    }))
  };
}

/**
 * 校验并清洗非校园类型的扩展资料
 * @param {string} type 论坛类型
 * @param {object} extra 客户端提交的 profileExtra
 * @returns {{ok:boolean, errors:string[], sanitized:object}}
 */
function validateProfileExtra(type, extra) {
  const preset = getForumTypePreset(type);
  const fields = preset.profileFields.filter(f => !f.legacy);
  const sanitized = {};
  const errors = [];

  if (fields.length === 0) return { ok: true, errors, sanitized };

  const src = (extra && typeof extra === 'object' && !Array.isArray(extra)) ? extra : {};
  for (const f of fields) {
    let v = src[f.key];
    v = v === undefined || v === null ? '' : String(v).trim();
    if (v.length > 100) {
      errors.push(`${f.label}不能超过 100 个字符`);
      continue;
    }
    if (/[<>"'`\\]/.test(v)) {
      errors.push(`${f.label}包含非法字符`);
      continue;
    }
    if (f.required && !v) {
      errors.push(`请填写${f.label}`);
      continue;
    }
    if (v) sanitized[f.key] = v;
  }
  return { ok: errors.length === 0, errors, sanitized };
}

/**
 * 只保留该类型定义的非遗留字段（用于资料展示/合并）
 */
function sanitizeProfileExtra(type, extra) {
  const preset = getForumTypePreset(type);
  const keys = preset.profileFields.filter(f => !f.legacy).map(f => f.key);
  const out = {};
  if (!extra || typeof extra !== 'object') return out;
  for (const k of keys) {
    if (extra[k] !== undefined && extra[k] !== null) out[k] = String(extra[k]);
  }
  return out;
}

module.exports = {
  FORUM_TYPES,
  DEFAULT_FORUM_TYPE,
  isValidForumType,
  getForumTypePreset,
  getInitialForumType,
  describeForumType,
  validateProfileExtra,
  sanitizeProfileExtra
};
