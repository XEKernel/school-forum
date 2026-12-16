const express = require('express');
const router = express.Router();
const forumTypeController = require('../controllers/forumTypeController');
const { requireAdmin } = require('../middleware/adminAuth');

// 当前论坛类型（公开）
router.get('/forum-type', forumTypeController.getCurrent);

// 管理端：可选类型列表
router.get('/admin/forum-types', requireAdmin, forumTypeController.listTypes);

// 管理端：切换论坛类型（先全量备份再切换）
router.post('/admin/forum-type/switch', requireAdmin, forumTypeController.switchType);

module.exports = router;
