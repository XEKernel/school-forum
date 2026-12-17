/**
 * 论坛类型主题
 * - 尽早把 data-forum-type 写到 <html>（避免刷新时先闪默认色）
 * - 再拉取当前论坛类型，更新主题色 / Logo 站点名 / 页面标题
 * - 颜色具体值在 css/theme.css（桌面）与 css/m-theme.css（移动端）中按 data-forum-type 定义
 */
(function () {
  var VALID = ['campus', 'tech', 'community'];
  var STORAGE_KEY = 'forumType';
  var THEME_COLORS = { campus: '#2b6cb0', tech: '#0f766e', community: '#b45309' };
  var root = document.documentElement;

  function normalize(v) {
    return VALID.indexOf(v) >= 0 ? v : 'campus';
  }

  // 先用缓存值（同步写入，首帧即是正确配色）
  var cached = null;
  try { cached = localStorage.getItem(STORAGE_KEY); } catch (e) { /* ignore */ }
  root.setAttribute('data-forum-type', normalize(cached));

  // 同步应用明暗主题（与 js/user.js 的 applyThemeEarly 优先级一致）：
  // 登录页等没有加载 user.js 的页面也必须有正确的 data-theme，否则暗色主题下是白底。
  (function applyThemeEarly() {
    var theme = null;
    try {
      var raw = localStorage.getItem('forumUser');
      if (raw) {
        var u = JSON.parse(raw);
        if (u && u.settings && u.settings.theme) theme = u.settings.theme;
      }
      if (theme !== 'dark' && theme !== 'light') {
        theme = localStorage.getItem('forumTheme');
      }
    } catch (e) { /* 隐私模式或脏数据：走默认 */ }
    root.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  })();

  var pendingForum = null;

  function updateBranding(forum) {
    if (!forum) return;
    var type = normalize(forum.id);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && THEME_COLORS[type]) meta.setAttribute('content', THEME_COLORS[type]);

    var siteName = forum.siteName || '';
    if (siteName) {
      var logoH = document.querySelector('.logo h1');
      if (logoH && logoH.textContent !== siteName &&
          (logoH.textContent.indexOf('论坛') >= 0 || logoH.textContent.indexOf('社区') >= 0)) {
        logoH.textContent = siteName;
      }
      // 移动端页眉品牌（保留内部图标节点，只替换文本节点）
      var mBrand = document.querySelector('.m-brand');
      if (mBrand) {
        for (var i = 0; i < mBrand.childNodes.length; i++) {
          var n = mBrand.childNodes[i];
          if (n.nodeType === 3 && n.nodeValue && n.nodeValue.indexOf('校园论坛') >= 0) {
            n.nodeValue = n.nodeValue.replace(/校园论坛/g, siteName);
          }
        }
      }
      if (document.title && document.title.indexOf('校园论坛') >= 0) {
        document.title = document.title.replace(/校园论坛/g, siteName);
      }
    }
  }

  function apply(forum) {
    if (!forum || !forum.id) return;
    pendingForum = forum;
    root.setAttribute('data-forum-type', normalize(forum.id));
    try { localStorage.setItem(STORAGE_KEY, normalize(forum.id)); } catch (e) { /* ignore */ }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { updateBranding(pendingForum); });
    } else {
      updateBranding(forum);
    }
    try {
      document.dispatchEvent(new CustomEvent('forumthemechange', { detail: forum }));
    } catch (e) { /* ignore */ }
  }

  function fetchForum() {
    if (typeof fetch !== 'function') return;
    fetch('/api/forum-type', { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data && data.success && data.forum) apply(data.forum);
      })
      .catch(function () { /* 离线或接口失败时保留默认/缓存 */ });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fetchForum);
  } else {
    fetchForum();
  }
})();
