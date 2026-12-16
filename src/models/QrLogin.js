const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * 扫码登录会话
 * 生命周期：pending（等待扫码）→ scanned（已扫描待确认）→ confirmed（已确认）
 *          → consumed（网页端已换取令牌）；或 cancelled / 过期（由 TTL 清理）
 */
const QrLoginSchema = new Schema({
  id: { type: String, required: true, unique: true, index: true },
  secret: { type: String, required: true },
  status: {
    type: String,
    enum: ['pending', 'scanned', 'confirmed', 'cancelled', 'consumed'],
    default: 'pending'
  },
  // 确认登录的用户 ID（App 扫码者）
  userId: { type: String, default: null },
  scannedById: { type: String, default: null },
  scannedByName: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
  scannedAt: { type: Date, default: null },
  confirmedAt: { type: Date, default: null },
  consumedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
}, {
  timestamps: false,
  collection: 'qr_logins'
});

module.exports = mongoose.models.QrLogin || mongoose.model('QrLogin', QrLoginSchema);
