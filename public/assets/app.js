import {
  api, h, mount, toast, richText, fmtTime, fmtRelative, fmtHoldRemaining, fmtApproxRelease,
  tlLabel, loginUrl, copyText, LOGIN_ERRORS, busy, userMenu, SITE_NAME, SITE_SUBTITLE, SITE_FOOTER,
  applySiteConfig, fmtLdc, fmtLdcOrMask, payoutChip, CREDIT_LOGIN_URL, isRecipientNotFoundHold, hasTimedHold,
} from './common.js';
import { loadPool } from './pool/index.js';
import { PALETTE, pad2, seeded } from './pool/palette.js';

const app = document.getElementById('app');
const nav = document.getElementById('nav');
const roomEl = document.getElementById('room');
const root = document.documentElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let me = null;
let cleanups = [];
let renderToken = 0;
const onCleanup = (fn) => cleanups.push(fn);
function beginRender() {
  const token = ++renderToken;
  cleanups.forEach((f) => { try { f(); } catch { /* */ } });
  cleanups = [];
  root.classList.remove('revealing');
  return token;
}

/* ---------------- 胶囊池 ---------------- */
// 调试用：?q=low / ?q=high / ?q=2d 强制渲染档位
const pool = loadPool({ quality: new URLSearchParams(location.search).get('q') || undefined }).catch(() => null);
if (location.hostname === 'localhost') pool.then((p) => { window.__pool = p; });   // 本地调试

/** 把一个池挂到元素上。three.js 还没加载完也可以先调用，加载好后自动补上。 */
function mountPool(kind, host, cfg, opts) {
  const handle = {
    view: null, cfg, dead: false,
    set(next) { this.cfg = next; this.view?.set(next); },
    call(method, ...args) { return this.view?.[method]?.(...args); },
  };
  pool.then((p) => {
    if (!p || handle.dead) return;
    handle.view = p[kind](host, opts);
    handle.view.set(handle.cfg);
    host.classList.add('is-live');
    host.classList.toggle('is-3d', !!p.is3d);
  });
  onCleanup(() => {
    handle.dead = true;
    handle.view?.destroy();
    host.classList.remove('is-live', 'is-3d');
  });
  return handle;
}
const poolCfg = (c, extra) => ({ seed: c.slug, total: c.total, remaining: c.remaining, status: c.status, ...extra });

/* ---------------- 路由 ---------------- */
function setTheme(theme) {
  root.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'room' ? '#0e0f12' : '#ecebe6');
}

function navigate(path) {
  if (path === location.pathname + location.search) return;
  history.pushState(null, '', path);
  route();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

/** 点开一扇视窗：视窗放大到铺满屏幕，然后人就站在房间里了 */
async function enterRoom(card, path) {
  const b = card.getBoundingClientRect();
  const cover = h('div.cover');
  document.body.append(cover);
  const from = { left: b.left + 'px', top: b.top + 'px', width: b.width + 'px', height: b.height + 'px', borderRadius: getComputedStyle(card).borderRadius };
  await cover.animate([
    { ...from, opacity: 0 },
    { ...from, opacity: 1, offset: 0.22 },
    { left: '0px', top: '0px', width: '100vw', height: '100vh', borderRadius: '0px', opacity: 1 },
  ], { duration: 620, easing: 'cubic-bezier(.65,0,.35,1)', fill: 'forwards' }).finished;
  navigate(path);
  await sleep(80);
  await cover.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 450, easing: 'ease-out', fill: 'forwards' }).finished;
  cover.remove();
}

document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin) return;
  e.preventDefault();
  const path = url.pathname + url.search;
  if (a.classList.contains('card') && !reduceMotion) enterRoom(a.querySelector('.win'), path);
  else navigate(path);
});
addEventListener('popstate', route);

function route() {
  const p = location.pathname;
  let m;
  if (p === '/' || p === '/index.html') renderHome();
  else if ((m = p.match(/^\/c\/([a-z0-9-]+)\/?$/))) renderCampaign(m[1]);
  else if (p === '/me' || p === '/me/') renderMine();
  else renderNotFound();
  for (const a of nav.querySelectorAll('a.nav-link')) {
    if (a.getAttribute('href') === p) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

function page(...children) {
  const el = h('div.page-enter', ...children);
  mount(app, el);
  return el;
}

/* ---------------- 共用片段 ---------------- */
const roll = (text) => h('span.roll', { 'data-t': text }, h('span', text));
const typeName = (c) => (c.type === 'cdk' ? 'CDK' : c.type === 'direct' ? '直接领' : '谜题');
const isLdcCampaign = (c) => c.reward_type === 'ldc' && c.ldc != null;
const heldCount = (c) => (isLdcCampaign(c) ? Math.max(0, Number(c.ldc.held_count) || 0) : 0);
const allHeld = (c) => c.status === 'active' && c.remaining <= 0 && heldCount(c) > 0;
const soldOut = (c) => c.status === 'active' && c.remaining <= 0 && heldCount(c) <= 0;

function ldcBadgeText(c) {
  if (!isLdcCampaign(c)) return null;
  if (c.ldc.split_mode === 'random') return '拼手气 · 总计 ' + fmtLdc(c.ldc.total_cents);
  const unit = c.ldc.unit_cents ?? Math.floor(c.ldc.total_cents / Math.max(1, c.total));
  return '定额 · 每份 ' + fmtLdc(unit);
}
function ldcBadge(c) {
  const text = ldcBadgeText(c);
  return text ? h('span.chip.ldc', text) : null;
}

function renderNav() {
  const links = [h('a.nav-link.opt', { href: '/', 'data-link': '' }, '活动')];
  if (me) links.push(h('a.nav-link.opt', { href: '/me', 'data-link': '' }, '我的奖品'));
  const right = me
    ? userMenu(me, {
      extraLinks: [
        h('a', { href: '/me', 'data-link': '' }, '我的奖品'),
        me.is_admin ? h('a', { href: '/admin' }, '管理后台') : null,
      ].filter(Boolean),
    })
    : h('a.btn.primary', { href: loginUrl(), onclick: (e) => { e.currentTarget.href = loginUrl(); } }, roll('登录'));
  mount(nav, ...links, right);
}

function statusChip(c) {
  if (c.status === 'upcoming') return h('span.chip', h('span.dot'), '即将开始');
  if (c.status === 'ended') return h('span.chip.dim', '已结束');
  if (allHeld(c)) return h('span.chip.gold', h('span.dot'), heldCount(c) + ' 份待激活');
  if (c.remaining <= 0) return h('span.chip.dim', '已领完');
  return h('span.chip.live', h('span.dot'), '进行中');
}
function timeText(c) {
  if (c.status === 'upcoming' && c.starts_at) return fmtRelative(c.starts_at) + '开始';
  if (c.status === 'ended') {
    const endTs = c.closed_at ?? c.ends_at;
    return endTs ? fmtRelative(endTs) + '结束' : '已结束';
  }
  if (c.ends_at) return fmtRelative(c.ends_at) + '截止';
  return fmtTime(c.created_at) + ' 发布';
}
function copyBtn(text, cls = 'btn.sm', label = '复制') {
  return h('button.' + cls, { type: 'button', onclick: () => copyText(text, '已复制') }, label);
}

function reloginSubLink(redirect) {
  return h('div.ldc-sub-link', '刚改过用户名？',
    h('a', {
      href: loginUrl(redirect),
      onclick: (e) => { e.currentTarget.href = loginUrl(redirect); },
    }, '重新登录刷新'));
}

function payoutErrorHint(prize, fallback) {
  return h('div.ldc-err', prize.payout_error || fallback,
    prize.payout_error_code === 'recipient_not_found' ? [
      ' ', h('a', {
        href: CREDIT_LOGIN_URL, target: '_blank', rel: 'noopener noreferrer',
      }, '登录积分站'),
    ] : null);
}

function mountHoldBar(expiresAt, probeExpire, { sm = false } = {}) {
  const timeEl = h('b.mono', '');
  const labelEl = h('span');
  const el = h('div.ldc-hold-bar', { class: sm ? 'sm' : undefined, role: 'timer' },
    h('span.dot'),
    labelEl);
  let stopped = false;
  let pauseCount = 0;
  let intervalId = null;
  let probeTimeoutId = null;
  let probeDelay = 5000;

  const isPaused = () => stopped || pauseCount > 0;
  const clearTimers = () => {
    if (intervalId !== null) { clearInterval(intervalId); intervalId = null; }
    if (probeTimeoutId !== null) { clearTimeout(probeTimeoutId); probeTimeoutId = null; }
  };
  const showCounting = (left) => {
    timeEl.textContent = fmtHoldRemaining(left);
    if (timeEl.parentNode !== labelEl) labelEl.replaceChildren('剩余 ', timeEl, ' 自动退回奖池');
  };
  const showSyncing = () => {
    timeEl.textContent = '00:00';
    labelEl.replaceChildren(timeEl, ' · 即将自动释放，正在同步状态…');
  };
  const scheduleProbe = (delay) => {
    clearTimers();
    if (isPaused()) return;
    probeTimeoutId = setTimeout(runProbe, delay);
  };
  const runProbe = async () => {
    probeTimeoutId = null;
    if (isPaused() || !el.isConnected) return;
    if (document.hidden) {
      scheduleProbe(probeDelay);
      return;
    }
    try {
      const changed = await probeExpire(isPaused);
      if (changed || isPaused() || !el.isConnected) return;
    } catch { /* 网络波动时退避重试 */ }
    probeDelay = Math.min(30_000, Math.round(probeDelay * 1.5));
    scheduleProbe(probeDelay);
  };
  const tick = () => {
    if (isPaused()) return;
    const left = expiresAt - Date.now();
    if (left <= 0) {
      clearTimers();
      showSyncing();
      void runProbe();
      return;
    }
    showCounting(left);
  };
  const startCountdown = () => {
    clearTimers();
    if (isPaused()) return;
    const left = expiresAt - Date.now();
    if (left <= 0) {
      showSyncing();
      scheduleProbe(probeDelay);
      return;
    }
    showCounting(left);
    intervalId = setInterval(tick, 1000);
  };
  const stop = () => {
    stopped = true;
    clearTimers();
  };
  const pause = () => {
    pauseCount++;
    clearTimers();
  };
  const resume = () => {
    if (stopped || pauseCount <= 0) return;
    pauseCount--;
    if (pauseCount > 0 || !el.isConnected) return;
    startCountdown();
  };

  startCountdown();
  onCleanup(stop);
  return { el, stop, pause, resume };
}

async function retryLdcPayout(slug, btn, onUpdate, { onExpired, onStart, onResume, onEnd } = {}) {
  onStart?.();
  const restore = busy(btn, '重试中…');
  let replaced = false;
  try {
    const res = await api('/api/campaigns/' + encodeURIComponent(slug) + '/retry-payout', { method: 'POST', body: {} });
    const paid = res.already_paid || res.prize?.payout_status === 'paid';
    if (paid) {
      toast(res.already_paid ? '该红包已到账' : '领款成功，已到账');
    } else if (res.prize?.payout_status === 'failed') {
      toast(
        hasTimedHold(res.prize)
          ? '积分站尚未找到你的账户，名额仍在保留中'
          : (res.prize.payout_error || '发放失败，请稍后重试'),
        'err',
      );
    } else if (res.prize?.payout_status === 'uncertain') {
      toast('发放结果待确认，请先检查余额变动');
    } else {
      toast('状态已更新');
    }
    if (res.prize) {
      replaced = true;
      await onUpdate(res.prize, { justPaid: paid && !res.already_paid });
    } else {
      restore();
    }
  } catch (err) {
    restore();
    if (err.code === 'login_required') { location.href = loginUrl(); return; }
    toast(err.message, 'err');
    if (err.code === 'hold_expired') {
      replaced = true;
      onExpired?.();
      return;
    }
    if (['payout_in_progress', 'payout_uncertain', 'payout_cancelled'].includes(err.code)) {
      try {
        const fresh = await api('/api/campaigns/' + encodeURIComponent(slug));
        if (fresh.my_claim) {
          replaced = true;
          await onUpdate(fresh.my_claim, { justPaid: false });
        }
      } catch { /* 忽略同步失败 */ }
    }
  } finally {
    onEnd?.();
    if (!replaced) onResume?.();
  }
}

async function releaseLdcHold(slug, btn, onReleased, { onStart, onResume, onEnd } = {}) {
  onStart?.();
  const restore = busy(btn, '释放中…');
  let released = false;
  try {
    await api('/api/campaigns/' + encodeURIComponent(slug) + '/release', { method: 'POST', body: {} });
    toast('已释放名额');
    released = true;
    onReleased();
  } catch (err) {
    restore();
    if (err.code === 'login_required') { location.href = loginUrl(); return; }
    if (err.code === 'no_active_hold') {
      toast(err.message || '名额已释放');
      released = true;
      onReleased();
      return;
    }
    toast(err.message, 'err');
  } finally {
    onEnd?.();
    if (!released) onResume?.();
  }
}
function errorView(e, retry) {
  return h('div.empty',
    h('div.big', '出了点问题'),
    h('p', e.message || String(e)),
    retry ? h('button.btn', { type: 'button', onclick: retry }, '重试') : null);
}
function sectionTitle(label, n) {
  return h('div.sec.rise', h('span.plus'), h('h2', label), h('span.n', pad2(n)));
}

/* ---------------- 首页 ---------------- */
async function renderHome() {
  const token = beginRender();
  setTheme('paper');
  document.title = SITE_NAME + ' · ' + SITE_SUBTITLE;
  const tally = h('div.tally');
  const list = h('div', h('div.windows', h('div.card.feature', h('div.win.skeleton'))));
  page(h('div.wrap',
    h('section.hero',
      h('div.marks', h('span.plus'), h('span.cap', SITE_FOOTER), h('span.rule'), h('span.cap', '每个活动限领一份'), h('span.plus')),
      h('h1.display',
        h('span.line', h('span', '每一颗，')),
        h('span.line', { style: { '--i': '1' } }, h('span', '都是', h('mark', '一份福利'), '。'))),
      h('div.hero-foot',
        h('p.rise', { style: { '--i': '5' } }, '答对谜题、输入论坛里放出的 CDK，或者直接拆开 LDC 红包，取走属于你的那一颗。使用 LINUX\u00a0DO 账号登录，先到先得。'),
        tally)),
    list));

  let data;
  try {
    data = await api('/api/campaigns');
  } catch (e) {
    if (token !== renderToken) return;
    mount(list, errorView(e, renderHome));
    return;
  }
  if (token !== renderToken) return;
  const all = data.campaigns;
  const live = all.filter((c) => c.status === 'active' && (c.remaining > 0 || heldCount(c) > 0));
  const upcoming = all.filter((c) => c.status === 'upcoming');
  const done = all.filter((c) => c.status === 'ended' || soldOut(c));
  const left = live.reduce((n, c) => n + c.remaining, 0);
  mount(tally,
    h('div.rise', { style: { '--i': '6' } }, h('b', pad2(live.length)), h('span.cap', '个活动进行中')),
    h('div.rise', { style: { '--i': '7' } }, h('b', pad2(left)), h('span.cap', '份待领取')));

  const blocks = [];
  if (live.length) blocks.push(sectionTitle('进行中', live.length), h('div.windows', ...live.map((c, i) => windowCard(c, i, i === 0))));
  if (upcoming.length) blocks.push(sectionTitle('即将开始', upcoming.length), h('div.windows', ...upcoming.map((c, i) => windowCard(c, i, !live.length && i === 0))));
  if (!live.length && !upcoming.length) blocks.push(idleWindow());
  if (done.length) {
    blocks.push(sectionTitle('已领完 · 已结束', done.length), h('div.rows', ...done.map((c, i) =>
      h('a.row.rise', { href: '/c/' + c.slug, 'data-link': '', style: { '--i': String(i) } },
        h('b', pad2(c.remaining) + '/' + c.total),
        h('span.row-title', c.title),
        h('span.cap', [ldcBadgeText(c), typeName(c), c.status === 'ended' ? timeText(c) : '已领完'].filter(Boolean).join(' · ')),
        h('span.arrow', { 'aria-hidden': 'true' }, '→')))));
  }
  mount(list, ...blocks);
}

function windowCard(c, i, feature) {
  const upcoming = c.status === 'upcoming';
  const win = h('div.win',
    h('canvas.pool-canvas', { 'aria-hidden': 'true' }),
    h('div.win-num', { 'aria-hidden': 'true' }, pad2(upcoming ? c.total : c.remaining)),
    h('div.win-ui',
      h('div.win-top',
        h('span.chip', typeName(c)), ldcBadge(c), statusChip(c),
        c.min_trust_level > 0 ? h('span.chip', 'TL ≥ ' + c.min_trust_level) : null,
        h('span.cap', timeText(c)))));
  const card = h('a.card.rise', { href: '/c/' + c.slug, 'data-link': '', class: feature ? 'feature' : undefined, style: { '--i': String(i) } },
    win,
    h('div.card-foot',
      h('h3', c.title),
      h('span.cap', upcoming
        ? '共 ' + c.total + ' 份'
        : allHeld(c)
          ? heldCount(c) + ' 份待激活 · 共 ' + c.total + ' 份'
          : '剩余 ' + c.remaining + ' / ' + c.total),
      h('span.go', { 'aria-hidden': 'true' }, '→')));
  const view = mountPool('card', win, poolCfg(c), { style: c.style });
  card.addEventListener('pointerenter', () => view.call('stir'));
  return card;
}

function idleWindow() {
  const win = h('div.win',
    h('canvas.pool-canvas', { 'aria-hidden': 'true' }),
    h('div.win-num', { 'aria-hidden': 'true' }, '00'),
    h('div.win-ui', h('div.win-top', h('span.chip.dim', '暂无活动'))));
  mountPool('card', win, { seed: 'idle', total: 0, remaining: 0, status: 'idle' });
  return h('div.windows', h('div.card.feature.rise', win,
    h('div.card-foot', h('h3', '池子还空着，下一批福利在路上。'), h('span.cap', '留意论坛的新帖子'))));
}

/* ---------------- 活动页 ---------------- */
async function renderCampaign(slug) {
  const token = beginRender();
  setTheme('room');
  const back = () => h('a.back', { href: '/', 'data-link': '' }, '← 全部活动');
  const holder = page(h('div.camp', back(), h('div.skeleton', { style: { height: '120px' } })));
  let data;
  try {
    data = await api('/api/campaigns/' + encodeURIComponent(slug));
  } catch (e) {
    if (token !== renderToken) return;
    if (e.status === 404) return renderNotFound('这个活动不存在，或者还没有发布。');
    mount(holder, h('div.camp', back(), errorView(e, () => renderCampaign(slug))));
    return;
  }
  if (token !== renderToken) return;
  const c = data.campaign;
  const isCdk = c.type === 'cdk';
  const isDirect = c.type === 'direct';
  const isRiddle = c.type === 'riddle';
  const isLdc = c.reward_type === 'ldc';
  const isGacha = c.style === 'gacha';
  document.title = c.title + ' · ' + SITE_NAME;

  const room = mountPool('room', roomEl, poolCfg(c), { art: 'right', style: c.style, text: holder });
  const remainEl = h('span', String(c.remaining));
  let statusChipEl = statusChip(c);
  const heldChipEl = h('span.chip.dim');
  const syncHeldChip = () => {
    const n = heldCount(c);
    heldChipEl.textContent = n + ' 份预留中';
    heldChipEl.classList.toggle('hidden', !(isLdc && c.status === 'active' && c.remaining > 0 && n > 0));
    if (statusChipEl.isConnected) {
      const nextChip = statusChip(c);
      statusChipEl.replaceWith(nextChip);
      statusChipEl = nextChip;
    }
  };
  syncHeldChip();
  const claimBox = h('div');
  const qLen = c.question ? [...c.question].length : 0;
  mount(holder, h('div.camp',
    back(),
    h('div.camp-head',
      h('div.camp-meta',
        h('span.chip.solid', typeName(c)), ldcBadge(c), statusChipEl,
        h('span.chip', '剩余 ', remainEl, ' / ' + c.total),
        heldChipEl,
        h('span.chip', c.min_trust_level > 0 ? '需要 ' + tlLabel(c.min_trust_level) + ' 及以上' : '所有信任等级'),
        c.starts_at && c.status === 'upcoming' ? h('span.chip', fmtTime(c.starts_at) + ' 开始') : null,
        c.closed_at ? h('span.chip.dim', fmtTime(c.closed_at) + ' 已结束') : (c.ends_at ? h('span.chip', fmtTime(c.ends_at) + ' 截止') : null)),
      h('h1.camp-title', c.title),
      c.description ? h('div.camp-desc', richText(c.description)) : null),
    isRiddle && c.status !== 'upcoming' && c.question
      ? h('div.q-wrap.rise', h('span.cap', '谜题'), h('p.q', { class: qLen > 48 ? 'l' : qLen > 16 ? 'm' : undefined }, c.question))
      : null,
    claimBox));

  let settled = !!data.my_claim;      // 已经领到手了，就不再因为库存变化重画页面
  let claiming = false;
  let activeClaim = data.my_claim ?? null;
  let holdBusyCount = 0;
  let stopActiveHold = null;
  const clearHoldTimer = () => { stopActiveHold?.(); stopActiveHold = null; };
  onCleanup(clearHoldTimer);

  const playReveal = async (prize) => {
    root.classList.add('revealing');
    await (room.call('reveal') ?? Promise.resolve());
    if (token !== renderToken) return;
    room.set(poolCfg(c));
    revealCard(prize, slug, (latest) => {
      if (token !== renderToken) return;
      room.call('endReveal');
      root.classList.remove('revealing');
      showClaimed(latest);
    }, () => {
      if (token !== renderToken) return;
      room.call('endReveal');
      root.classList.remove('revealing');
      renderCampaign(slug);
    });
  };

  const showClaimed = (prize) => {
    settled = true;
    activeClaim = prize;
    clearHoldTimer();
    if (prize.reward_type === 'ldc') {
      const st = prize.payout_status;
      const isMasked = prize.amount_cents == null;
      const timedHold = hasTimedHold(prize);
      const refreshIfActive = () => { if (token === renderToken) renderCampaign(slug); };
      const onRetryUpdate = async (next, meta) => {
        if (token !== renderToken) return;
        if (timedHold && !hasTimedHold(next) && c.ldc) {
          c.ldc.held_count = Math.max(0, (Number(c.ldc.held_count) || 0) - 1);
          syncHeldChip();
        }
        if (meta?.justPaid && isMasked) {
          clearHoldTimer();
          await playReveal(next);
          return;
        }
        showClaimed(next);
      };
      if (timedHold) {
        const probeHoldExpiry = async (isPaused) => {
          const fresh = await api('/api/campaigns/' + encodeURIComponent(slug));
          if (token !== renderToken) return true;
          if (isPaused() || holdBusyCount > 0) return false;
          const nextClaim = fresh.my_claim;
          if (!nextClaim) {
            toast('预留已到期，名额已退回奖池');
            renderCampaign(slug);
            return true;
          }
          if (!hasTimedHold(nextClaim) || nextClaim.id !== prize.id || nextClaim.hold_expires_at !== prize.hold_expires_at) {
            if (fresh.campaign) {
              c.remaining = fresh.campaign.remaining;
              if (fresh.campaign.ldc) c.ldc = fresh.campaign.ldc;
              remainEl.textContent = String(c.remaining);
              syncHeldChip();
              room.set(poolCfg(c, { frozen: room.cfg.frozen }));
            }
            showClaimed(nextClaim);
            return true;
          }
          return false;
        };
        const bar = mountHoldBar(prize.hold_expires_at, probeHoldExpiry);
        stopActiveHold = bar.stop;
        const holdActions = [
          h('a.btn.accent', { href: CREDIT_LOGIN_URL, target: '_blank', rel: 'noopener noreferrer' }, '前往登录积分站 ↗'),
          h('button.btn.primary', {
            type: 'button',
            onclick: (e) => retryLdcPayout(slug, e.currentTarget, onRetryUpdate, {
              onStart: () => { holdBusyCount++; bar.pause(); },
              onEnd: () => { holdBusyCount = Math.max(0, holdBusyCount - 1); },
              onResume: bar.resume,
              onExpired: refreshIfActive,
            }),
          }, '已激活，重试领款'),
          h('button.btn.ghost.sm', {
            type: 'button',
            onclick: (e) => releaseLdcHold(slug, e.currentTarget, refreshIfActive, {
              onStart: () => { holdBusyCount++; bar.pause(); },
              onEnd: () => { holdBusyCount = Math.max(0, holdBusyCount - 1); },
              onResume: bar.resume,
            }),
          }, '放弃并释放名额'),
        ];
        mount(claimBox, h('div.prize.rise',
          h('div.prize-head', h('span.pill'), h('span.cap', '名额预留中 · ' + fmtTime(prize.claimed_at)), payoutChip(st, prize)),
          h('div.ldc-amount', { class: isMasked ? 'is-masked' : undefined }, fmtLdcOrMask(prize)),
          bar.el,
          h('div.ldc-meta',
            h('div', '名额已为你保留，请先前往登录积分站激活账户后回来重试领款。'),
            h('div.faint', '若你是 TL2 及以下青春版且未开通积分站，可直接释放名额给其他站友。'),
            reloginSubLink()),
          h('div.prize-foot',
            h('span.faint', '也可在「我的奖品」里继续处理'),
            h('div.ldc-actions', ...holdActions))));
        return;
      }

      const metaItems = [];
      const actions = [];
      if (st === 'paid') {
        metaItems.push(h('div', '已发放到你的 LINUX DO Credit 账户' + (prize.paid_at ? ' · ' + fmtTime(prize.paid_at) : '')));
        if (prize.trade_no) {
          metaItems.push(h('div.mono', '流水号：' + prize.trade_no));
          actions.push(copyBtn(prize.trade_no, 'btn.sm', '复制流水号'));
        }
      } else if (st === 'pending') {
        metaItems.push(h('div', '正在向你的 LINUX DO Credit 账户发放，请稍候刷新查看。'));
        actions.push(h('button.btn.sm', {
          type: 'button',
          onclick: async (e) => {
            const restore = busy(e.currentTarget, '刷新中…');
            try {
              const fresh = await api('/api/campaigns/' + encodeURIComponent(slug));
              if (token !== renderToken) return;
              if (fresh.my_claim) showClaimed(fresh.my_claim);
              else renderCampaign(slug);
            } catch (err) { if (token === renderToken) { restore(); toast(err.message, 'err'); } }
          },
        }, '刷新状态'));
      } else if (st === 'failed') {
        metaItems.push(payoutErrorHint(prize, '发放失败，请稍后重试领款。'));
        if (prize.payout_error_code === 'username_mismatch') {
          metaItems.push(h('div', '如果你刚修改过 LINUX DO 用户名，请先重新登录刷新用户名，再点击重试领款。'));
        } else if (prize.payout_error_code === 'recipient_not_found') {
          metaItems.push(reloginSubLink());
        }
        actions.push(h('button.btn.accent', {
          type: 'button',
          onclick: (e) => retryLdcPayout(slug, e.currentTarget, onRetryUpdate, {
            onStart: () => { holdBusyCount++; },
            onEnd: () => { holdBusyCount = Math.max(0, holdBusyCount - 1); },
            onExpired: refreshIfActive,
          }),
        }, '重试领款'));
        if (prize.payout_error_code === 'username_mismatch') {
          actions.push(h('a.btn', {
            href: loginUrl(),
            onclick: (e) => { e.currentTarget.href = loginUrl(); },
          }, '重新登录刷新用户名'));
        }
      } else if (st === 'uncertain') {
        if (prize.out_trade_no) {
          metaItems.push(h('div.mono', '单号：' + prize.out_trade_no));
          actions.push(copyBtn(prize.out_trade_no, 'btn.sm', '复制单号'));
        }
        metaItems.push(h('div', '发放请求超时或响应异常，实际可能已到账。请先查看 LINUX DO Credit 余额与流水；如确认未到账，请联系站长并提供此单号核实。'));
      } else if (st === 'cancelled') {
        metaItems.push(h('div', '此笔红包发放已取消。'));
      }
      mount(claimBox, h('div.prize.rise',
        h('div.prize-head', h(isMasked ? 'span.pill' : 'span.pill.open'), h('span.cap', '你已领取 · ' + fmtTime(prize.claimed_at)), payoutChip(st, prize)),
        h('div.ldc-amount', { class: isMasked ? 'is-masked' : undefined }, fmtLdcOrMask(prize)),
        h('div.ldc-meta', ...metaItems),
        h('div.prize-foot',
          h('span.faint', '可随时在「我的奖品」里再次查看'),
          actions.length ? h('div.ldc-actions', ...actions) : null)));
      return;
    }
    mount(claimBox, h('div.prize.rise',
      h('div.prize-head', h('span.pill.open'), h('span.cap', '你已领取 · ' + fmtTime(prize.claimed_at))),
      h('div.code', richText(prize.content)),
      h('div.prize-foot', h('span.faint', '可随时在「我的奖品」里再次查看'), copyBtn(prize.content, 'btn.accent'))));
  };
  const notice = (text, cls, sub) => h('div.notice.rise', { class: cls }, h('div', text, sub ? h('small', sub) : null));

  let releaseHintEl = null;
  let releaseTimer = null;
  const clearReleaseTimer = () => { if (releaseTimer !== null) { clearTimeout(releaseTimer); releaseTimer = null; } };
  onCleanup(clearReleaseTimer);
  const scheduleReleaseRefresh = (nextAt) => {
    clearReleaseTimer();
    if (typeof nextAt !== 'number') return;
    const delay = nextAt - Date.now() + 800;
    if (delay > 0 && delay < 3600_000) {
      releaseTimer = setTimeout(() => { if (token === renderToken && !settled && !claiming) renderCampaign(slug); }, delay);
    }
  };

  // 进行中、即将开始或当前存在待激活预留时，定期同步库存与预留状态（兼容慢时钟客户端）
  if (c.status !== 'ended' || hasTimedHold(activeClaim)) {
    const timer = setInterval(async () => {
      if (document.hidden || root.classList.contains('revealing') || claiming) return;
      try {
        const res = await api('/api/campaigns/' + encodeURIComponent(slug));
        if (token !== renderToken || claiming) return;
        const next = res.campaign;
        if (hasTimedHold(activeClaim) && holdBusyCount === 0) {
          const nextClaim = res.my_claim;
          if (!nextClaim) {
            toast('预留已超时，名额已退回奖池');
            renderCampaign(slug);
            return;
          }
          if (!hasTimedHold(nextClaim) || nextClaim.id !== activeClaim.id || nextClaim.hold_expires_at !== activeClaim.hold_expires_at) {
            c.remaining = next.remaining;
            if (next.ldc) c.ldc = next.ldc;
            remainEl.textContent = String(c.remaining);
            syncHeldChip();
            room.set(poolCfg(c, { frozen: room.cfg.frozen }));
            showClaimed(nextClaim);
            if (next.status === 'ended' && !hasTimedHold(nextClaim)) clearInterval(timer);
            return;
          }
        }
        const availabilityFlipped = (next.remaining <= 0) !== (c.remaining <= 0);
        const heldChanged = heldCount(next) !== heldCount(c);
        if ((next.status !== c.status || availabilityFlipped || (c.remaining <= 0 && heldChanged)) && !settled) {
          renderCampaign(slug);
          return;
        }
        if (next.status === 'ended' && !hasTimedHold(activeClaim)) clearInterval(timer);
        if (next.ldc) c.ldc = next.ldc;
        if (releaseHintEl && allHeld(c)) {
          const hint = fmtApproxRelease(c.ldc.next_release_at);
          releaseHintEl.textContent = hint ? '（' + hint + '）' : '';
          scheduleReleaseRefresh(c.ldc.next_release_at);
        }
        if (next.remaining !== c.remaining || heldChanged) {
          c.remaining = next.remaining;
          remainEl.textContent = String(c.remaining);
          syncHeldChip();
          room.set(poolCfg(c, { frozen: room.cfg.frozen }));
        }
      } catch { /* 下次再试 */ }
    }, 15000);
    onCleanup(() => clearInterval(timer));
  }

  if (data.my_claim) { showClaimed(data.my_claim); return; }
  if (c.status === 'ended') { mount(claimBox, notice('活动已经结束，感谢参与。')); return; }
  if (c.status === 'upcoming') { mount(claimBox, countdown(c, slug)); return; }
  if (c.remaining <= 0) {
    if (allHeld(c)) {
      const releaseHint = fmtApproxRelease(c.ldc.next_release_at);
      releaseHintEl = h('span', releaseHint ? '（' + releaseHint + '）' : '');
      mount(claimBox, h('div.notice.rise.hold',
        h('div',
          '当前暂无空闲名额 · 有 ' + heldCount(c) + ' 份名额待激活',
          releaseHintEl,
          h('small', '页面会自动刷新，有空余名额后将立即开放领取。'))));
      scheduleReleaseRefresh(c.ldc.next_release_at);
      return;
    }
    mount(claimBox, notice(isLdc ? '红包已经被领完了，下次早点来。' : isGacha ? '扭蛋机已经被扭空了，下次早点来。' : '这一池已经被领完了，下次早点来。'));
    return;
  }
  if (!me) {
    const actionHint = isCdk ? '兑换' : isDirect ? (isLdc ? '拆红包' : '领取') : '作答';
    mount(claimBox, h('div.claim.rise',
      h('div.claim-row', h('a.btn.accent.lg', { href: loginUrl() }, roll('使用 LINUX DO 登录'))),
      h('div.msg.faint', '登录后即可' + actionHint + '，每人限领一份。')));
    return;
  }
  if (me.active === false || me.silenced) {
    mount(claimBox, notice('你的 LINUX DO 账号当前处于受限状态，暂时无法参与。', 'warn'));
    return;
  }
  if (me.trust_level < c.min_trust_level) {
    mount(claimBox, notice('本活动需要 ' + tlLabel(c.min_trust_level) + ' 及以上，你当前是 ' + tlLabel(me.trust_level) + '。', 'warn', '如果你的等级刚刚提升，退出后重新登录即可刷新。'));
    return;
  }

  // 输入：直接领只有一颗按钮；谜题是一颗长胶囊；CDK 是分成四段的胶囊
  let input = null;
  let field = null;
  if (isCdk) {
    const cells = [];
    const segs = [0, 1, 2, 3].map(() => h('span.seg4', ...[0, 1, 2, 3].map(() => { const b = h('b'); cells.push(b); return b; })));
    input = h('input', { type: 'text', name: 'code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: '40', 'aria-label': 'CDK，共 16 位', enterkeyhint: 'send', required: true });
    field = h('div.code-pill', h('div', { 'aria-hidden': 'true', style: { display: 'contents' } }, ...segs), input);
    // 输入框本身是透明的，光标只能在末尾；全选（Ctrl+A / Tab 进入）要保留，这样重新输入或粘贴是替换而不是追加
    const caret = () => requestAnimationFrame(() => {
      const n = input.value.length, a = input.selectionStart, b = input.selectionEnd;
      const all = n > 0 && a === 0 && b === n && document.activeElement === input;
      field.classList.toggle('all', all);
      if (!all && (a !== n || b !== n)) input.setSelectionRange(n, n);
    });
    const sync = () => {
      const raw = input.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 16);
      const formatted = raw.match(/.{1,4}/g)?.join('-') ?? '';
      if (formatted !== input.value) input.value = formatted;
      cells.forEach((b, i) => { b.textContent = raw[i] ?? ''; b.classList.toggle('cur', i === Math.min(raw.length, 15)); });
      segs.forEach((s, i) => {
        const on = raw.length >= (i + 1) * 4;
        if (on && !s.classList.contains('on')) room.call(isGacha ? 'coin' : 'stir');
        s.classList.toggle('on', on);
      });
      caret();
    };
    input.addEventListener('input', sync);
    for (const ev of ['focus', 'blur', 'click', 'keyup', 'select']) input.addEventListener(ev, caret);
    sync();
  } else if (isRiddle) {
    input = h('input', { type: 'text', name: 'answer', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: '写下你的答案', maxlength: '200', 'aria-label': '答案', enterkeyhint: 'send', required: true });
    field = h('div.field-pill', input);
  }
  const ctaText = isDirect
    ? (isLdc ? '拆红包' : isGacha ? '扭一个' : '立即领取')
    : (isGacha ? '扭一个' : isCdk ? '兑换' : '揭晓');
  const btn = h('button.btn.accent.lg', { type: 'submit' }, ctaText);
  const msg = h('div.msg', { role: 'alert' });
  const form = h('form.claim.rise', { class: isDirect ? 'is-direct' : undefined, novalidate: true },
    h('div.claim-row', field, btn),
    msg);
  mount(claimBox, form);
  if (input && !matchMedia('(pointer: coarse)').matches) setTimeout(() => input.focus({ preventScroll: true }), reduceMotion ? 0 : 900);

  let lockedUntil = 0;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    let payload = {};
    if (!isDirect) {
      const value = input.value.trim();
      if (!value) { msg.className = 'msg'; msg.textContent = isCdk ? '请输入 CDK' : '请先写下答案'; input.focus(); return; }
      payload = isCdk ? { code: value } : { answer: value };
    }
    if (Date.now() < lockedUntil) return;
    msg.textContent = '';
    const busyText = isDirect ? (isLdc ? '拆开中…' : '领取中…') : isCdk ? (isLdc ? '兑换发放中…' : '兑换中…') : (isLdc ? '验证并拆红包…' : '验证中…');
    const restore = busy(btn, busyText);
    claiming = true;
    try {
      const res = await api('/api/campaigns/' + encodeURIComponent(slug) + '/claim', { method: 'POST', body: payload });
      if (token !== renderToken) return;
      if (res.already) {
        toast(hasTimedHold(res.prize) ? '你已有一个待激活的预留名额' : '你已经领过这个活动的福利了');
        showClaimed(res.prize);
        return;
      }
      settled = true;
      c.remaining = Math.max(0, c.remaining - 1);
      remainEl.textContent = String(c.remaining);
      const deferredLdcFailed = res.prize.reward_type === 'ldc' &&
        res.prize.payout_status === 'failed' &&
        (res.prize.amount_cents == null || isRecipientNotFoundHold(res.prize));
      if (deferredLdcFailed) {
        if (c.ldc && hasTimedHold(res.prize)) {
          c.ldc.held_count = (Number(c.ldc.held_count) || 0) + 1;
        }
        syncHeldChip();
        room.set(poolCfg(c));
        showClaimed(res.prize);
        return;
      }
      syncHeldChip();
      msg.className = 'msg ok';
      msg.textContent = isDirect ? (isLdc ? '抢到了！' : '领取成功') : isCdk ? 'CDK 有效' : '答对了';
      await sleep(reduceMotion ? 0 : 420);
      if (token !== renderToken) return;
      // 揭晓：熄灯，属于你的那一颗飞到面前打开（扭蛋机：先转旋钮出蛋，再飞到面前拧开）
      await playReveal(res.prize);
    } catch (err) {
      if (token !== renderToken) return;
      restore();
      msg.className = 'msg';
      if (err.code === 'recipient_not_found') {
        msg.replaceChildren(
          err.message || '未找到你的 LINUX DO Credit 账户，请先登录积分站激活后再试。',
          h('span.msg-links',
            h('a', { href: CREDIT_LOGIN_URL, target: '_blank', rel: 'noopener noreferrer' }, '前往登录积分站 ↗'),
            h('a', {
              href: loginUrl(),
              onclick: (ev) => { ev.currentTarget.href = loginUrl(); },
            }, '刚改过用户名？重新登录刷新')),
        );
        return;
      }
      msg.replaceChildren(err.message);
      if ((err.code === 'wrong_answer' || err.code === 'invalid_code') && field && input) {
        room.call('shock', 1);
        field.classList.remove('shake'); void field.offsetWidth; field.classList.add('shake');
        input.select();
      } else if (err.code === 'rate_limited') {
        // 尝试太多：整池冻住，解冻前不能再试
        const secs = Number(err.data?.retry_after) || 60;
        lockedUntil = Date.now() + secs * 1000;
        btn.disabled = true;
        room.set(poolCfg(c, { frozen: true }));
        const label = btn.textContent;
        const tick = () => {
          const leftSecs = Math.ceil((lockedUntil - Date.now()) / 1000);
          if (leftSecs <= 0) {
            btn.disabled = false; btn.textContent = label; msg.textContent = ''; clearInterval(timer);
            room.set(poolCfg(c));
            return;
          }
          btn.textContent = leftSecs + ' 秒后解冻';
        };
        const timer = setInterval(tick, 1000);
        onCleanup(() => clearInterval(timer));
        tick();
      } else if (err.code === 'login_required') {
        location.href = loginUrl();
      } else if (['sold_out', 'ended', 'not_started', 'not_found'].includes(err.code)) {
        const reload = setTimeout(() => { if (token === renderToken) renderCampaign(slug); }, 1500);
        onCleanup(() => clearTimeout(reload));
      }
    } finally {
      claiming = false;
    }
  });
}

function revealCard(prize, slug, onClose, onExpired) {
  const revealToken = renderToken;
  let current = prize;
  let closed = false;
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const card = h('div.reveal-card');
  const el = h('div.reveal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '你的福利' }, card);
  const isAlive = () => !closed && revealToken === renderToken && el.isConnected;
  function dismiss() {
    closed = true;
    document.removeEventListener('keydown', onKey);
    el.remove();
  }
  function close() {
    if (!isAlive()) return;
    dismiss();
    onClose(current);
  }
  function expire() {
    if (!isAlive()) return;
    dismiss();
    if (onExpired) onExpired();
    else onClose(current);
  }

  let focusTarget = null;
  if (prize.reward_type === 'ldc') {
    const drawLdc = (p, animate) => {
      current = p;
      const isMasked = p.amount_cents == null;
      const amountText = fmtLdcOrMask(p);
      const codeEl = animate && !isMasked
        ? h('div.reveal-code', [...amountText].map((ch, i) => h('span', { style: { '--i': String(i) } }, ch)))
        : h('div.reveal-code', { class: isMasked ? 'is-masked' : undefined }, amountText);
      const st = p.payout_status;
      const meta = [];
      const actions = [];
      let primaryBtn = null;
      if (st === 'paid') {
        meta.push(h('div', '已发放到你的 LINUX DO Credit 账户'));
        if (p.trade_no) {
          meta.push(h('div.mono', '流水号：' + p.trade_no));
          actions.push(copyBtn(p.trade_no, 'btn.lg', '复制流水号'));
        }
        primaryBtn = h('button.btn.accent.lg', { type: 'button', onclick: close }, '收下');
        actions.push(primaryBtn);
      } else if (st === 'failed') {
        meta.push(payoutErrorHint(p, '发放失败，你可以重试领款。'));
        if (p.payout_error_code === 'username_mismatch') {
          meta.push(h('div', '请先重新登录刷新用户名，再点击重试领款。'));
        } else if (p.payout_error_code === 'recipient_not_found') {
          meta.push(reloginSubLink());
        }
        primaryBtn = h('button.btn.accent.lg', {
          type: 'button',
          onclick: (e) => retryLdcPayout(slug, e.currentTarget, (next) => {
            if (!isAlive()) return;
            drawLdc(next, next.payout_status === 'paid');
          }, { onExpired: expire }),
        }, '重试领款');
        actions.push(primaryBtn);
        if (p.payout_error_code === 'username_mismatch') {
          actions.push(h('a.btn.lg', {
            href: loginUrl(),
            onclick: (e) => { e.currentTarget.href = loginUrl(); },
          }, '重新登录刷新用户名'));
        }
        actions.push(h('button.btn.lg', { type: 'button', onclick: close }, '关闭'));
      } else if (st === 'uncertain') {
        if (p.out_trade_no) {
          meta.push(h('div.mono', '单号：' + p.out_trade_no));
          actions.push(copyBtn(p.out_trade_no, 'btn.lg', '复制单号'));
        }
        meta.push(h('div', '发放请求超时或响应异常，实际可能已到账。请先检查 Credit 余额，如确认未到账请联系站长核实。'));
        primaryBtn = h('button.btn.accent.lg', { type: 'button', onclick: close }, '我知道了');
        actions.push(primaryBtn);
      } else {
        meta.push(h('div', st === 'cancelled' ? '此笔红包发放已取消。' : '正在发放中，稍后可在「我的奖品」查看结果。'));
        primaryBtn = h('button.btn.accent.lg', { type: 'button', onclick: close }, '收下');
        actions.push(primaryBtn);
      }
      mount(card,
        h('div.cap', '属于你的 LDC 红包'),
        codeEl,
        payoutChip(st, p),
        h('div.ldc-meta.reveal-meta', ...meta),
        h('div.reveal-actions', ...actions),
        h('div.faint', '之后可以在「我的奖品」里再次查看'));
      focusTarget = primaryBtn;
    };
    drawLdc(prize, true);
  } else {
    const text = String(prize.content);
    const chars = [...text];
    const long = chars.length > 72 || text.includes('\n');
    const code = h('div.reveal-code', { class: long ? 'long' : undefined },
      long ? richText(text) : chars.map((ch, i) => h('span', { style: { '--i': String(i) } }, ch)));
    const copy = copyBtn(text, 'btn.accent.lg');
    mount(card,
      h('div.cap', '属于你的那一颗'),
      code,
      h('div.reveal-actions', copy, h('button.btn.lg', { type: 'button', onclick: close }, '收下')),
      h('div.faint', '之后可以在「我的奖品」里再次查看'));
    focusTarget = copy;
  }

  document.body.append(el);
  document.addEventListener('keydown', onKey);
  onCleanup(dismiss);
  focusTarget?.focus({ preventScroll: true });
}

function countdownLabel(c) {
  const what = c.style === 'gacha' ? '扭蛋机开放' : c.reward_type === 'ldc' ? '开抢' : '开池';
  return c.type === 'riddle' ? '谜题将在' + what + '时揭晓 · ' : what + '倒计时 · ';
}

function countdown(c, slug) {
  const units = [['天', 86400], ['时', 3600], ['分', 60], ['秒', 1]];
  const nums = units.map(() => h('b', '--'));
  const cols = units.map(([label], i) => h('div', nums[i], h('span.cap', label)));
  const tick = () => {
    const left = Math.max(0, Math.floor((c.starts_at - Date.now()) / 1000));
    if (left <= 0) {
      clearInterval(timer);
      const reload = setTimeout(() => renderCampaign(slug), 800);
      onCleanup(() => clearTimeout(reload));
    }
    units.forEach(([, sec], i) => {
      const v = i === 0 ? Math.floor(left / sec) : Math.floor((left % units[i - 1][1]) / sec);
      const s = pad2(v);
      if (nums[i].textContent !== s) nums[i].textContent = s;
    });
    cols[0].classList.toggle('hidden', left < 86400);
    seps[0].classList.toggle('hidden', left < 86400);
  };
  const seps = [h('span.sep', ':'), h('span.sep', ':'), h('span.sep', ':')];
  const timer = setInterval(tick, 1000);
  onCleanup(() => clearInterval(timer));
  const el = h('div.rise', { style: { display: 'grid', gap: '16px' } },
    h('span.cap', countdownLabel(c) + fmtTime(c.starts_at)),
    h('div.count', { role: 'timer' }, cols[0], seps[0], cols[1], seps[1], cols[2], seps[2], cols[3]));
  tick();
  return el;
}

/* ---------------- 我的奖品 ---------------- */
async function renderMine() {
  const token = beginRender();
  setTheme('paper');
  document.title = '我的奖品 · ' + SITE_NAME;
  const head = (n) => h('div.mine-head',
    h('h1.display.sm', h('span.line', h('span', '我的', h('mark', '奖品')))),
    n == null ? null : h('div.tally', h('div.rise', h('b', pad2(n)), h('span.cap', '颗已打开'))));
  if (!me) {
    page(h('div.wrap', head(), h('div.empty', h('div.big', '登录后查看你的奖品'), h('a.btn.primary.lg', { href: loginUrl() }, roll('使用 LINUX DO 登录')))));
    return;
  }
  const holder = page(h('div.wrap', head(), h('div.skeleton', { style: { height: '180px' } })));
  try {
    const { claims } = await api('/api/my/claims');
    if (token !== renderToken) return;
    if (!claims.length) {
      mount(holder, h('div.wrap', head(0), h('div.empty.rise', h('div.big', '还没有打开过胶囊'), h('p', '答对一道谜题、兑换一个 CDK，或拆开一个红包，它就会出现在这里。'), h('a.btn.primary', { href: '/', 'data-link': '' }, roll('去看看活动')))));
      return;
    }
    const MINE_PROBE_COOLDOWN_MS = 4000;
    let busyOps = 0;
    const holdBars = new Set();
    let mineProbeInFlight = null;
    let lastMineProbeAt = 0;
    let lastMineProbeData = null;

    const beginMineOp = () => {
      if (busyOps++ === 0) {
        for (const b of holdBars) b.pause();
      }
    };
    const endMineOp = () => {
      if (busyOps > 0 && --busyOps === 0) {
        for (const b of holdBars) b.resume();
      }
    };
    const fetchCoalescedMineClaims = () => {
      if (mineProbeInFlight) return mineProbeInFlight;
      const now = Date.now();
      if (lastMineProbeData && now - lastMineProbeAt < MINE_PROBE_COOLDOWN_MS) {
        return Promise.resolve(lastMineProbeData);
      }
      const req = api('/api/my/claims').then((fresh) => {
        lastMineProbeData = fresh;
        lastMineProbeAt = Date.now();
        return fresh;
      }).finally(() => {
        if (mineProbeInFlight === req) mineProbeInFlight = null;
      });
      mineProbeInFlight = req;
      return req;
    };

    const renderTicket = (x, i) => {
      const timedHold = hasTimedHold(x);
      const isMasked = x.reward_type === 'ldc' && x.amount_cents == null;
      const pill = h(timedHold || isMasked ? 'span.pill' : 'span.pill.open', {
        'aria-hidden': 'true',
        style: { '--c': PALETTE[Math.floor(seeded(x.campaign_slug)() * PALETTE.length)] },
      });
      const info = h('div', { style: { 'min-width': '0' } },
        h('a.ticket-title', { href: '/c/' + x.campaign_slug, 'data-link': '' }, x.campaign_title),
        h('div.cap', (timedHold ? '预留于 ' : '领取于 ') + fmtTime(x.claimed_at)));
      if (x.reward_type !== 'ldc') {
        return h('article.ticket.rise', { style: { '--i': String(i + 1) } }, pill, info, h('div.code', richText(x.content)), copyBtn(x.content));
      }
      const st = x.payout_status;
      const details = [];
      const actions = [];
      let stopTicketHold = null;
      const refreshMineIfActive = () => { if (token === renderToken) renderMine(); };
      if (timedHold) {
        const probeMineHold = async (isPaused) => {
          const fresh = await fetchCoalescedMineClaims();
          if (token !== renderToken) return true;
          if (isPaused() || busyOps > 0) return false;
          const next = fresh.claims.find((item) => item.id === x.id);
          if (!next || !hasTimedHold(next) || next.hold_expires_at !== x.hold_expires_at) {
            renderMine();
            return true;
          }
          return false;
        };
        const bar = mountHoldBar(x.hold_expires_at, probeMineHold, { sm: true });
        holdBars.add(bar);
        if (busyOps > 0) bar.pause();
        stopTicketHold = () => { holdBars.delete(bar); bar.stop(); };
        onCleanup(() => holdBars.delete(bar));
        details.push(
          bar.el,
          h('div', '请先前往登录积分站激活后再试；未开通积分站可直接释放名额。'),
          reloginSubLink('/me'),
        );
        actions.push(
          h('a.btn.sm.accent', { href: CREDIT_LOGIN_URL, target: '_blank', rel: 'noopener noreferrer' }, '登录积分站 ↗'),
          h('button.btn.sm.primary', {
            type: 'button',
            onclick: (e) => retryLdcPayout(x.campaign_slug, e.currentTarget, (updated) => {
              if (token !== renderToken) return;
              stopTicketHold?.();
              article.replaceWith(renderTicket({ ...x, ...updated }, i));
            }, {
              onStart: beginMineOp,
              onEnd: endMineOp,
              onExpired: refreshMineIfActive,
            }),
          }, '重试领款'),
          h('button.btn.sm.ghost', {
            type: 'button',
            onclick: (e) => releaseLdcHold(x.campaign_slug, e.currentTarget, () => {
              stopTicketHold?.();
              refreshMineIfActive();
            }, {
              onStart: beginMineOp,
              onEnd: endMineOp,
            }),
          }, '释放名额'),
        );
      } else if (st === 'paid') {
        details.push(h('div.mono', x.trade_no ? '流水号 ' + x.trade_no : '已发放到 Credit 账户'));
        if (x.trade_no) actions.push(copyBtn(x.trade_no, 'btn.sm', '复制流水号'));
      } else if (st === 'pending') {
        details.push(h('div', '正在发放中，请稍候刷新'));
        actions.push(h('button.btn.sm', { type: 'button', onclick: refreshMineIfActive }, '刷新'));
      } else if (st === 'failed') {
        details.push(payoutErrorHint(x, '发放失败，请重试领款'));
        if (x.payout_error_code === 'recipient_not_found') {
          details.push(reloginSubLink('/me'));
        }
        actions.push(h('button.btn.sm.accent', {
          type: 'button',
          onclick: (e) => retryLdcPayout(x.campaign_slug, e.currentTarget, (updated) => {
            if (token !== renderToken) return;
            article.replaceWith(renderTicket({ ...x, ...updated }, i));
          }, {
            onStart: beginMineOp,
            onEnd: endMineOp,
            onExpired: refreshMineIfActive,
          }),
        }, '重试领款'));
        if (x.payout_error_code === 'username_mismatch') {
          actions.push(h('a.btn.sm', { href: loginUrl('/me') }, '重新登录'));
        }
      } else if (st === 'uncertain') {
        details.push(h('div.mono', (x.out_trade_no ? '单号 ' + x.out_trade_no + ' · ' : '') + '待确认，请先检查余额'));
        if (x.out_trade_no) actions.push(copyBtn(x.out_trade_no, 'btn.sm', '复制单号'));
      } else if (st === 'cancelled') {
        details.push(h('div', '已取消发放'));
      }
      const article = h('article.ticket.is-ldc.rise', { style: { '--i': String(i + 1) } },
        pill,
        info,
        h('div.ticket-ldc',
          h('div.ticket-ldc-head',
            h('span.ldc-amount.sm', { class: isMasked ? 'is-masked' : undefined }, fmtLdcOrMask(x)),
            payoutChip(st, x)),
          h('div.ldc-meta.sm', ...details)),
        actions.length ? h('div.ldc-actions', ...actions) : h('span'));
      return article;
    };
    const shelf = h('div.win.shelf.rise', h('canvas.pool-canvas', { 'aria-hidden': 'true' }), h('div.win-num', { 'aria-hidden': 'true' }, pad2(claims.length)));
    mount(holder, h('div.wrap', head(claims.length), shelf,
      h('div.tickets', ...claims.map((x, i) => renderTicket(x, i)))));
    mountPool('card', shelf, { seed: 'mine-' + me.username, total: claims.length, remaining: claims.length, status: 'mine' });
  } catch (e) {
    if (token !== renderToken) return;
    if (e.status === 401) { me = null; renderNav(); return renderMine(); }
    mount(holder, h('div.wrap', head(), errorView(e, renderMine)));
  }
}

function renderNotFound(text = '你要找的页面不在这里。') {
  beginRender();
  setTheme('paper');
  document.title = '找不到页面 · ' + SITE_NAME;
  page(h('div.wrap', { style: { 'padding-top': '8vh' } },
    h('div.empty', h('div.big', '这里什么都没有'), h('p', text), h('a.btn.primary', { href: '/', 'data-link': '' }, roll('回到首页')))));
}

/* ---------------- 启动 ---------------- */
(async function boot() {
  const params = new URLSearchParams(location.search);
  const le = params.get('login_error');
  if (le) {
    toast(LOGIN_ERRORS[le] || '登录失败，请重试', 'err');
    params.delete('login_error');
    const qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
  }
  try {
    const res = await api('/api/me');
    me = res.user;
    applySiteConfig(res.site);
  } catch { me = null; }
  renderNav();
  route();
})();
