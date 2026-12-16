/**
 * 论坛类型管理与切换
 *
 * 切换铁律：先全量备份，再更新配置。备份失败则拒绝切换。
 */
const { v4: uuidv4 } = require('uuid');
const { readConfig, updateConfig } = require('../utils/configUtils');
const {
  FORUM_TYPES,
  isValidForumType,
  getForumTypePreset,
  describeForumType
} = require('../config/forumTypes');
const { backupAllData } = require('../utils/forumBackup');
const { generateErrorResponse, generateSuccessResponse } = require('../utils/validationUtils');
const Category = require('../models/Category');
const logger = require('../utils/logger');

const forumTypeController = {
  // 当前论坛类型（公开）
  async getCurrent(req, res) {
    try {
      const config = readConfig();
      const type = isValidForumType(config.forum?.type) ? config.forum.type : 'campus';
      res.json(generateSuccessResponse({
        forum: describeForumType(type, config.forum?.siteName),
        lastSwitch: config.forum?.lastSwitch || null
      }));
    } catch (error) {
      logger.logError('获取论坛类型失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 管理端：列出所有可选论坛类型
  async listTypes(req, res) {
    try {
      const config = readConfig();
      const current = isValidForumType(config.forum?.type) ? config.forum.type : 'campus';
      const types = Object.values(FORUM_TYPES).map(t => ({
        id: t.id,
        name: t.name,
        description: t.description,
        siteName: t.siteName,
        tagline: t.tagline,
        icon: t.icon,
        profileFields: t.profileFields.map(f => ({
          key: f.key, label: f.label, type: f.type, required: !!f.required, placeholder: f.placeholder || ''
        })),
        defaultCategories: t.defaultCategories.map(c => c.name)
      }));
      res.json(generateSuccessResponse({ current, types }));
    } catch (error) {
      logger.logError('获取论坛类型列表失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  },

  // 管理端：切换论坛类型（先全量备份，再切换；可选在栏目为空时写入默认栏目）
  async switchType(req, res) {
    try {
      const adminId = req.admin.id;
      const { type, seedCategories } = req.body || {};

      if (!isValidForumType(type)) {
        return res.status(400).json(generateErrorResponse('无效的论坛类型'));
      }

      const config = readConfig();
      const currentType = isValidForumType(config.forum?.type) ? config.forum.type : 'campus';
      if (currentType === type) {
        return res.status(400).json(generateErrorResponse('当前已是该论坛类型'));
      }

      logger.logSecurityEvent('管理员切换论坛类型：开始备份', { adminId, from: currentType, to: type });

      // 1) 备份（失败则中止，不改任何状态）
      let backup;
      try {
        backup = await backupAllData({
          label: `forum-type-${currentType}-to-${type}`,
          meta: { fromType: currentType, toType: type, by: adminId }
        });
      } catch (backupError) {
        logger.logError('论坛类型切换备份失败，已中止', { error: backupError.message, adminId });
        return res.status(500).json(generateErrorResponse('备份失败，已中止切换：' + backupError.message));
      }

      // 2) 更新配置
      const switchedAt = new Date().toISOString();
      updateConfig({
        forum: {
          type,
          siteName: config.forum?.siteName || '',
          lastSwitch: { from: currentType, to: type, at: switchedAt, by: adminId, backupPath: backup.dir }
        }
      });

      // 3) 可选：栏目为空时写入该类型默认栏目
      let seededCategories = 0;
      let seedSkipped = null;
      if (seedCategories === true || seedCategories === 'true') {
        const existing = await Category.countDocuments({});
        if (existing === 0) {
          const preset = getForumTypePreset(type);
          const docs = preset.defaultCategories.map((c, idx) => ({
            id: uuidv4(),
            name: c.name,
            description: c.description || '',
            icon: c.icon || 'fa-folder',
            color: c.color || '#2b6cb0',
            order: idx,
            isActive: true,
            postCount: 0,
            createdBy: adminId,
            createdAt: new Date()
          }));
          if (docs.length) {
            await Category.insertMany(docs);
            seededCategories = docs.length;
          }
        } else {
          seedSkipped = `已存在 ${existing} 个栏目，未覆盖默认栏目`;
        }
      }

      logger.logUserAction('切换论坛类型', adminId, null, {
        from: currentType,
        to: type,
        backupPath: backup.dir,
        seededCategories
      });

      res.json(generateSuccessResponse({
        from: currentType,
        to: type,
        switchedAt,
        backupPath: backup.dir,
        backupCounts: backup.manifest.collections,
        seededCategories,
        seedSkipped,
        forum: describeForumType(type, config.forum?.siteName)
      }, '论坛类型已切换（已先完成全量备份）'));
    } catch (error) {
      logger.logError('切换论坛类型失败', { error: error.message });
      res.status(500).json(generateErrorResponse('服务器内部错误', 500));
    }
  }
};

module.exports = forumTypeController;
