const express = require('express');
const router = express.Router();
const qrLoginController = require('../controllers/qrLoginController');
const { authenticateUser, optionalAuth } = require('../middleware/jwtAuth');

// 创建扫码登录二维码
router.post('/auth/qr-login/create', qrLoginController.create);
// 轮询二维码状态
router.get('/auth/qr-login/:id/status', qrLoginController.status);
// App 扫码（需登录）
router.post('/auth/qr-login/:id/scan', authenticateUser, qrLoginController.scan);
// App 确认登录（需登录）
router.post('/auth/qr-login/:id/confirm', authenticateUser, qrLoginController.confirm);
// 取消（App 或网页端凭 secret）
router.post('/auth/qr-login/:id/cancel', optionalAuth, qrLoginController.cancel);
// 网页端换取令牌（一次性）
router.post('/auth/qr-login/:id/exchange', qrLoginController.exchange);

module.exports = router;
