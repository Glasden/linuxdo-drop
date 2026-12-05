// 共享工具：API 请求、DOM 构建、提示、格式化
export let SITE_NAME = 'LINUX DO Drop';
export let SITE_SUBTITLE = '每一颗都是一份福利';
export let SITE_FOOTER = 'LINUX DO 网友福利站';
export const siteConfig = {
  name: SITE_NAME,
  subtitle: SITE_SUBTITLE,
  footer: SITE_FOOTER,
  card_brand: 'LINUX DO · DROP',
};

export function applySiteConfig(site) {
  if (!site || typeof site !== 'object') return siteConfig;
  if (typeof site.name === 'string' && site.name.trim()) {
    SITE_NAME = site.name.trim();
    siteConfig.name = SITE_NAME;
  }
  if (typeof site.subtitle === 'string' && site.subtitle.trim()) {
    SITE_SUBTITLE = site.subtitle.trim();
    siteConfig.subtitle = SITE_SUBTITLE;
  }
  if (typeof site.footer === 'string' && site.footer.trim()) {
    SITE_FOOTER = site.footer.trim();
    siteConfig.footer = SITE_FOOTER;
  }
  if (typeof site.card_brand === 'string' && site.card_brand.trim()) {
    siteConfig.card_brand = site.card_brand.trim();
  }
  const brandEl = document.getElementById('site-brand') || document.querySelector('.brand > span');
  if (brandEl) brandEl.textContent = SITE_NAME;
  const footEl = document.getElementById('site-footer');
  if (footEl) {
    footEl.textContent = SITE_FOOTER && SITE_FOOTER !== SITE_NAME ? SITE_NAME + ' · ' + SITE_FOOTER : SITE_NAME;
  }
  return siteConfig;
}

export class ApiError extends Error {
  constructor(code, message, status, data) {
    super(message);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError('network', '网络错误，请检查网络后重试', 0, null);
  }
  if (res.status === 204) return null;
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const e = data && data.error;
    const code = (typeof e === 'string' ? e : e?.code) || 'http_' + res.status;
    const msg = (typeof e === 'string' ? data?.message : e?.message) || data?.message || '请求失败（' + res.status + '）';
    throw new ApiError(code, msg, res.status, data);
  }
  return data;
}

/** h('div.card#id', {attrs}, ...children)：只用 textContent / 属性，不拼 HTML */
export function h(sel, attrs, ...children) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) {
    if (attrs !== undefined && attrs !== null) children.unshift(attrs);
    attrs = {};
  }
  const m = sel.match(/^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i);
  const el = document.createElement((m && m[1]) || 'div');
  if (m && m[2]) {
    for (const part of m[2].match(/[.#][\w-]+/g)) {
      if (part[0] === '.') el.classList.add(part.slice(1));
      else el.id = part.slice(1);
    }
  }
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'style' && typeof v === 'object') for (const [p, pv] of Object.entries(v)) el.style.setProperty(p, pv);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'required' || k === 'readOnly') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === true) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function mount(target, ...children) {
  target.replaceChildren();
  append(target, children);
}

const URL_RE = /https?:\/\/[^\s<>"'`，。！？、；：（）【】《》]+/g;
/** 把文本里的 http(s) 链接变成 <a>，其余保持纯文本 */
export function richText(text) {
  const frag = document.createDocumentFragment();
  const s = String(text ?? '');
  let last = 0;
  for (const m of s.matchAll(URL_RE)) {
    let url = m[0].replace(/[).,;:!?]+$/, '');
    if (m.index > last) frag.append(s.slice(last, m.index));
    frag.append(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow' }, url));
    last = m.index + url.length;
  }
  if (last < s.length) frag.append(s.slice(last));
  return frag;
}

let toastBox;
export function toast(msg, kind = '') {
  if (!toastBox) { toastBox = h('div.toasts', { role: 'status', 'aria-live': 'polite' }); document.body.append(toastBox); }
  const t = h('div.toast', { class: kind }, msg);
  toastBox.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 220); }, kind === 'err' ? 3600 : 2200);
}

export async function copyText(text, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
  }
  toast(label);
}

export function download(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const pad = (n) => String(n).padStart(2, '0');
export function fmtTime(ms) {
  if (ms == null) return '';
  const d = new Date(ms);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return (sameYear ? '' : d.getFullYear() + '-') + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
export function fmtRelative(ms) {
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const units = [[86400000, '天'], [3600000, '小时'], [60000, '分钟']];
  for (const [u, name] of units) {
    if (abs >= u) {
      const n = Math.floor(abs / u);
      return diff > 0 ? n + ' ' + name + '后' : n + ' ' + name + '前';
    }
  }
  return diff > 0 ? '马上' : '刚刚';
}
export function fmtCountdown(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const rest = pad(Math.floor((s % 86400) / 3600)) + ':' + pad(Math.floor((s % 3600) / 60)) + ':' + pad(s % 60);
  return d > 0 ? d + ' 天 ' + rest : rest;
}
/** 宽限期倒计时：< 1 小时显示 MM:SS，否则显示完整倒计时 */
export function fmtHoldRemaining(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 3600) return pad(Math.floor(s / 60)) + ':' + pad(s % 60);
  return fmtCountdown(s * 1000);
}
export function fmtApproxRelease(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const diff = ms - Date.now();
  if (diff <= 60_000) return '最早 1 分钟内可能释放';
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return '最早约 ' + mins + ' 分钟后可能释放';
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return '最早约 ' + hours + ' 小时' + (remMins > 0 ? ' ' + remMins + ' 分钟' : '') + '后可能释放';
}
/** ms -> datetime-local 输入框的值 */
export function toLocalInput(ms) {
  if (ms == null) return '';
  const d = new Date(ms);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
export function fromLocalInput(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

export const TL_NAMES = ['新用户', '基本用户', '成员', '活跃用户', '领导者'];
export function tlLabel(n) {
  return 'TL' + n + (TL_NAMES[n] ? ' ' + TL_NAMES[n] : '');
}

export const LDC_MAX_CENTS = 100_000_000;

/** 整数分（centi-LDC）格式化为两位小数字符串，无浮点漂移 */
export function fmtLdcNum(cents) {
  const n = Math.trunc(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return sign + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
}

export function fmtLdc(cents) {
  return fmtLdcNum(cents) + ' LDC';
}

/** 严格解析 LDC 金额输入为正整数 centi-LDC（0.01 ~ 1,000,000.00），无效返回 null */
export function parseLdcInput(str) {
  const s = String(str ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > LDC_MAX_CENTS) return null;
  return cents;
}

export const CREDIT_LOGIN_URL = 'https://credit.linux.do/login';

export function isRecipientNotFoundHold(prize) {
  return prize?.reward_type === 'ldc' &&
    prize.payout_status === 'failed' &&
    prize.payout_error_code === 'recipient_not_found';
}

export function hasTimedHold(prize) {
  return isRecipientNotFoundHold(prize) &&
    typeof prize.hold_expires_at === 'number' &&
    Number.isFinite(prize.hold_expires_at);
}

/** 金额为空（发放中或未到账屏蔽）时返回平静占位文案，绝不格式化为 0.00 LDC */
export function fmtLdcOrMask(prize) {
  if (prize && typeof prize.amount_cents === 'number' && Number.isFinite(prize.amount_cents)) {
    return fmtLdc(prize.amount_cents);
  }
  if (prize?.payout_status === 'pending') return '发放确认中';
  if (prize?.payout_error_code === 'recipient_not_found') return '待激活揭晓';
  return '到账后揭晓';
}

export const PAYOUT_STATUS = {
  paid: { label: '已到账', cls: 'jade' },
  pending: { label: '发放中', cls: 'gold' },
  failed: { label: '发放失败', cls: 'warn' },
  uncertain: { label: '待确认', cls: 'warn' },
  cancelled: { label: '已取消', cls: 'dim' },
};

export function payoutChip(status, prize) {
  if (prize && hasTimedHold(prize)) {
    return h('span.chip.gold', '待激活预留');
  }
  const meta = PAYOUT_STATUS[status] || { label: status || '未知', cls: 'dim' };
  return h('span.chip', { class: meta.cls }, meta.label);
}

export function loginUrl(redirect = location.pathname + location.search + location.hash) {
  return '/auth/login?redirect=' + encodeURIComponent(redirect);
}

export async function logout() {
  try { await api('/auth/logout', { method: 'POST' }); } catch { /* 忽略 */ }
  location.reload();
}

export const LOGIN_ERRORS = {
  denied: '你取消了授权',
  state_mismatch: '登录状态已失效，请重新登录',
  token_failed: '登录失败：无法从 LINUX DO 获取令牌',
  userinfo_failed: '登录失败：无法读取 LINUX DO 用户信息',
};

/** 按钮进入忙碌态，返回恢复函数 */
export function busy(btn, text) {
  const old = [...btn.childNodes];
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.replaceChildren(h('span.spin'), text ?? btn.textContent);
  return () => { btn.disabled = false; btn.classList.remove('is-busy'); btn.replaceChildren(...old); };
}

export function userMenu(me, { extraLinks = [] } = {}) {
  const dd = h('div.dropdown.hidden', { role: 'menu' },
    h('div.who', h('strong', me.name || me.username), '@' + me.username + ' · ' + tlLabel(me.trust_level)),
    ...extraLinks,
    h('button', { type: 'button', onclick: logout }, '退出登录'),
  );
  const initial = () => h('span.avatar.initial', { 'aria-hidden': 'true' }, [...(me.name || me.username || '?')][0].toUpperCase());
  let avatar = initial();
  if (me.avatar_url) {
    avatar = h('img.avatar', { src: me.avatar_url, alt: '', referrerpolicy: 'no-referrer' });
    avatar.addEventListener('error', () => avatar.replaceWith(initial()), { once: true });
  }
  const chip = h('button.user-chip', { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    avatar,
    h('span.name', me.name || me.username),
  );
  const wrap = h('div.user-menu', chip, dd);
  chip.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = dd.classList.toggle('hidden') === false;
    chip.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) { dd.classList.add('hidden'); chip.setAttribute('aria-expanded', 'false'); }
  });
  return wrap;
}
