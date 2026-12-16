// 扫码登录引导页：显示当前二维码状态（由手机 App 扫描并确认后，电脑端会自动登录）
(function () {
  var statusEl = document.getElementById('qr-page-status');
  var params = new URLSearchParams(window.location.search);
  var id = params.get('id');
  if (!statusEl) return;

  if (!id) {
    statusEl.textContent = '缺少二维码参数，请回到登录页重新获取二维码。';
    return;
  }

  function poll() {
    fetch('/api/auth/qr-login/' + encodeURIComponent(id) + '/status')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.success) {
          statusEl.textContent = '二维码已失效，请回到登录页重新获取。';
          return;
        }
        var st = data.status;
        if (st === 'pending') {
          statusEl.textContent = '请使用校园论坛 App 的「扫一扫」扫描二维码，并在 App 上确认登录。';
        } else if (st === 'scanned') {
          statusEl.textContent = '已扫描，请在 App 上确认登录' + (data.scannerName ? '（' + data.scannerName + '）' : '') + '。';
        } else if (st === 'confirmed') {
          statusEl.textContent = '已确认，请回到电脑端登录页继续操作（浏览器会自动登录）。';
        } else if (st === 'cancelled') {
          statusEl.textContent = '本次登录已取消，请回到登录页重新获取二维码。';
        } else if (st === 'expired') {
          statusEl.textContent = '二维码已过期，请回到登录页刷新二维码。';
        } else {
          statusEl.textContent = '二维码已使用。';
        }
      })
      .catch(function () { /* 忽略临时网络错误 */ });
  }

  poll();
  setInterval(poll, 2000);
})();
