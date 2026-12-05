import {
  api, h, mount, toast, copyText, download, fmtTime, tlLabel, loginUrl, busy, userMenu,
  toLocalInput, fromLocalInput, SITE_NAME, applySiteConfig, fmtLdc, fmtLdcNum, parseLdcInput, LDC_MAX_CENTS,
  PAYOUT_STATUS, payoutChip,
} from './common.js';

const app = document.getElementById('app');
const nav = document.getElementById('nav');
const crumbs = document.getElementById('crumbs');
let me = null;
/** 当前挂载的活动详情页：同一活动内切标签、操作后刷新都在这上面原地更新，不重建整页 */
let view = null;
let ldcConfigured = null;
let defaultLdcHoldMinutes = 10;
let abnormalFilterState = { campaignId: null, enabled: false };

function syncDefaultHold(res) {
  if (typeof res?.default_ldc_hold_minutes === 'number' && Number.isFinite(res.default_ldc_hold_minutes)) {
    defaultLdcHoldMinutes = res.default_ldc_hold_minutes;
  }
}
const campaignHeldCount = (c) => Math.max(0, Number(c?.ldc_held_count ?? c?.stats?.ldc?.held_count) || 0);
const campaignHoldMinutes = (c) => (typeof c?.ldc_hold_minutes === 'number' ? c.ldc_hold_minutes : null);
const campaignEffectiveHoldMinutes = (c) =>
  Number(c?.ldc_effective_hold_minutes) || campaignHoldMinutes(c) || defaultLdcHoldMinutes;


const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };
addEventListener('hashchange', route);

function page(...children) {
  const el = h('div.page-enter.admin', ...children);
  mount(app, el);
  return el;
}

/** 顶栏面包屑：null 隐藏（列表页、登录页） */
function setCrumb(label) {
  if (!crumbs) return;
  if (label == null) { crumbs.hidden = true; mount(crumbs); return; }
  mount(crumbs,
    h('a', { href: '#/' }, '活动管理'),
    h('span.sep', { 'aria-hidden': 'true' }, '/'),
    h('span.cur', { title: label }, label));
  crumbs.hidden = false;
}

const backLink = () => h('a.back-pill', { href: '#/' }, h('span.arr', { 'aria-hidden': 'true' }, '←'), '活动列表');

function route() {
  if (!me || !me.is_admin) return;
  const p = location.hash.replace(/^#/, '') || '/';
  let m;
  if (p === '/' || p === '') return renderList();
  if (p === '/new') return renderEditor(null);
  if ((m = p.match(/^\/c\/(\d+)(?:\/(settings|prizes|cdks|claims))?$/))) {
    const id = Number(m[1]);
    const tab = m[2] || 'settings';
    // 同一活动内换标签（含浏览器前进/后退）：只换下方内容，标题、统计、链接都不动
    if (view && view.id === id && view.holder.isConnected) return showTab(view, tab, { keep: true });
    return renderCampaign(id, tab);
  }
  go('#/');
}

/** 操作之后原地刷新当前活动（重新拉详情），停留在当前标签 */
function refreshCampaign(id) {
  const tab = view && view.id === id ? view.tab : 'settings';
  return renderCampaign(id, tab, { refresh: true });
}

function normalizeTab(c, tab) {
  if (tab === 'prizes' && c.reward_type === 'ldc') return 'settings';
  if (tab === 'cdks' && c.type !== 'cdk') return 'settings';
  return tab;
}

/** 标签切换用 replaceState：来回切标签不堆历史记录，浏览器后退一次就回到列表 */
function onTabClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  const href = e.currentTarget.getAttribute('href');
  if (location.hash !== href) history.replaceState(history.state, '', href);
  route();
}

function renderTab(c, tab, box) {
  if (tab === 'settings') { mount(box, editorForm(c), renderForumCard(c)); return null; }
  if (tab === 'prizes') return renderPrizes(c, box);
  if (tab === 'cdks') return renderCdks(c, box);
  return renderClaims(c, box);
}

/** 选中块滑到当前标签；animate=false 时直接就位（首次渲染、原地刷新） */
function placeTabIndicator(tabsNav, animate) {
  const ind = tabsNav.querySelector('.tabs-ind');
  const cur = tabsNav.querySelector('a[aria-current="page"]');
  if (!ind || !cur || !tabsNav.isConnected) return;
  if (!animate) ind.style.transition = 'none';
  ind.style.width = cur.offsetWidth + 'px';
  ind.style.transform = 'translateX(' + cur.offsetLeft + 'px)';
  if (!animate) { void ind.offsetWidth; ind.style.transition = ''; }
  tabsNav.classList.add('has-ind');
}

/**
 * 换标签内容。keep=true 时旧内容先留着（稍等变淡），新内容准备好再一次性替换，
 * 页面高度不会塌成骨架屏，滚动位置和滚动条都不跳。
 */
function showTab(v, want, { keep = false, force = false } = {}) {
  const tab = normalizeTab(v.c, want);
  if (tab !== want) history.replaceState(history.state, '', '#/c/' + v.id + '/' + tab);
  if (!force && tab === v.tab) return;
  v.tab = tab;
  for (const a of v.nav.querySelectorAll('a[data-tab]')) {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  placeTabIndicator(v.nav, !force);
  const seq = ++v.seq;
  const pane = h('div.tab-pane');
  const task = renderTab(v.c, tab, pane);
  const swap = () => {
    if (seq !== v.seq || !v.content.isConnected) return;
    v.content.classList.remove('is-loading');
    v.content.removeAttribute('aria-busy');
    mount(v.content, pane);
  };
  if (!task || !keep) { swap(); return; }
  v.content.classList.add('is-loading');
  v.content.setAttribute('aria-busy', 'true');
  task.then(swap, swap);
}

function typeLabel(t) {
  return t === 'cdk' ? 'CDK 兑换' : t === 'direct' ? '直接领取' : '谜题';
}
function typeShortLabel(t) {
  return t === 'cdk' ? 'CDK' : t === 'direct' ? '直接领取' : '谜题';
}
function closeReasonLabel(reason) {
  return reason === 'expired' ? '到期结算' : reason === 'manual' ? '手动结束' : '已结算';
}
function ldcConfigBanner(configured) {
  if (configured !== false) return null;
  return h('div.notice.warn.admin-banner',
    h('span.ico', '⚠️'),
    h('div',
      '尚未配置 LDC 发款密钥（LDC_CLIENT_ID / LDC_CLIENT_SECRET），LDC 红包活动暂时无法发放。',
      h('small', '请在 config.env、环境变量或 Worker Secrets 中配置 LDC_CLIENT_ID 和 LDC_CLIENT_SECRET。')));
}

function chipFor(c) {
  const out = [];
  out.push(c.published ? h('span.chip.jade', '已发布') : h('span.chip.dim', '草稿'));
  if (!c.listed) out.push(h('span.chip', '不在首页'));
  if (c.status === 'upcoming') out.push(h('span.chip.gold', '未开始'));
  else if (c.status === 'ended') out.push(h('span.chip.dim', '已结束'));
  else out.push(h('span.chip.red', '进行中'));
  return out;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) { return '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n'); }

function confirmAction(text) { return window.confirm(text); }

/* ---------------- 列表 ---------------- */
/** 列表整行可点：链接、按钮照常；拖选文字时不跳；中键或 Ctrl/⌘ 点击在新标签打开 */
const ROW_SKIP = 'a, button, input, select, textarea, label';
function onRowClick(e) {
  const tr = e.target.closest('tr[data-href]');
  if (!tr || e.target.closest(ROW_SKIP)) return;
  if (e.type === 'click' ? e.button !== 0 : e.button !== 1) return;
  if (String(getSelection() ?? '')) return;
  if (e.type === 'auxclick' || e.ctrlKey || e.metaKey) window.open(location.pathname + location.search + tr.dataset.href, '_blank', 'noopener');
  else location.hash = tr.dataset.href;
}
function onRowMouseDown(e) {
  // 中键按下时不要出现浏览器的自动滚动图标
  if (e.button === 1 && e.target.closest('tr[data-href]') && !e.target.closest(ROW_SKIP)) e.preventDefault();
}

async function renderList() {
  document.title = '活动管理 · ' + SITE_NAME;
  setCrumb(null);
  const banner = h('div');
  const body = h('div', h('div.skeleton', { style: { height: '220px' } }));
  page(
    h('div.admin-bar', h('h1', '活动管理'), h('a.btn.primary', { href: '#/new' }, '＋ 新建活动')),
    banner,
    body);
  let res;
  try { res = await api('/api/admin/campaigns'); } catch (e) { mount(body, h('div.empty', e.message)); return; }
  const { campaigns } = res;
  if (typeof res.ldc_configured === 'boolean') ldcConfigured = res.ldc_configured;
  syncDefaultHold(res);
  mount(banner, ldcConfigBanner(ldcConfigured));
  if (!campaigns.length) {
    mount(body, h('div.empty', h('div.big', '还没有活动'), h('p', '点右上角「新建活动」，出一道谜题、发一批 CDK，或发一个 LDC 红包。')));
    return;
  }
  mount(body, h('div.table-wrap', h('table.table',
    h('thead', h('tr', ...['活动', '类型 / 奖励', '状态', '进度（已领/总数）', 'CDK（已用/总数）', '创建时间', ''].map((t) => h('th', t)))),
    h('tbody', { onclick: onRowClick, onauxclick: onRowClick, onmousedown: onRowMouseDown }, ...campaigns.map((c) => {
      const isLdc = c.reward_type === 'ldc' && c.ldc != null;
      const held = isLdc ? campaignHeldCount(c) : 0;
      const abnormal = isLdc && c.stats.ldc
        ? (c.stats.ldc.failed_count || 0) + (c.stats.ldc.uncertain_count || 0) + (c.stats.ldc.pending_count || 0)
        : 0;
      return h('tr.row-link', { dataset: { href: '#/c/' + c.id } },
        h('td', h('a.row-title', { href: '#/c/' + c.id }, c.title), h('div.faint.mono.sub-meta', '/c/' + c.slug)),
        h('td',
          h('div', typeShortLabel(c.type) + (c.style === 'gacha' ? ' · 扭蛋机' : '')),
          isLdc ? h('div.faint.mono.sub-meta', 'LDC ' + (c.ldc.split_mode === 'random' ? '拼手气' : '定额') + ' · ' + fmtLdc(c.ldc.total_cents)) : null),
        h('td', h('div.chips-row',
          ...chipFor(c),
          c.closed_at !== null && c.closed_at !== undefined ? h('span.chip.dim', closeReasonLabel(c.close_reason)) : null,
          held > 0 ? h('span.chip.gold', '待激活 ' + held) : null,
          abnormal > 0 ? h('span.chip.warn', '异常 ' + abnormal) : null)),
        h('td.num', isLdc ? c.stats.claims + ' / ' + c.ldc.count : c.stats.prizes_claimed + ' / ' + c.stats.prizes_total),
        h('td.num', c.type === 'cdk' ? c.stats.cdks_used + ' / ' + c.stats.cdks_total : '—'),
        h('td.num.faint', fmtTime(c.created_at)),
        h('td', h('a.btn.sm.ghost', { href: '/c/' + c.slug, target: '_blank', rel: 'noopener' }, '前台 ↗')));
    })))));
}

/* ---------------- 活动详情 ---------------- */
async function renderCampaign(id, tab, { refresh = false } = {}) {
  const inPlace = refresh && view && view.id === id && view.holder.isConnected;
  let holder;
  if (inPlace) {
    holder = view.holder;
    // 刷新期间旧内容稍等变淡，表示正在更新
    view.content.classList.add('is-loading');
    view.content.setAttribute('aria-busy', 'true');
  } else {
    view = null;
    setCrumb(null);
    holder = page(h('div.skeleton', { style: { height: '160px' } }));
  }
  let res;
  try { res = await api('/api/admin/campaigns/' + id); } catch (e) {
    if (!holder.isConnected) return;
    if (inPlace) {
      view.content.classList.remove('is-loading');
      view.content.removeAttribute('aria-busy');
      toast(e.message, 'err');
      return;
    }
    mount(holder, h('div.empty', h('div.big', e.status === 404 ? '活动不存在' : '加载失败'), h('p', e.message), h('p', { style: { 'margin-top': '14px' } }, h('a.btn', { href: '#/' }, '返回列表'))));
    return;
  }
  if (!holder.isConnected) return; // 加载期间已经离开这个页面
  const c = res.campaign;
  if (typeof res.ldc_configured === 'boolean') ldcConfigured = res.ldc_configured;
  syncDefaultHold(res);
  const isLdc = c.reward_type === 'ldc';
  const held = isLdc ? campaignHeldCount(c) : 0;
  const isClosed = c.closed_at !== null && c.closed_at !== undefined;
  const deleteBlocked = isLdc && (c.stats?.claims ?? 0) > 0;
  document.title = c.title + ' · 管理 · ' + SITE_NAME;
  const publicUrl = location.origin + '/c/' + c.slug;
  const togglePublish = async (e) => {
    const restore = busy(e.currentTarget);
    try {
      await api('/api/admin/campaigns/' + id, { method: 'PATCH', body: { published: !c.published } });
      toast(c.published ? '已取消发布' : '已发布');
      refreshCampaign(id);
    } catch (err) { restore(); toast(err.message, 'err'); }
  };
  const closeCampaign = async (e) => {
    if (!confirmAction('确定立即结束红包活动「' + c.title + '」并收回未领余量？\n结束后新用户将无法领取，未领份数会记入已收回余量；已领取但发放失败的记录仍可重试。')) return;
    const restore = busy(e.currentTarget, '结算中…');
    try {
      const r = await api('/api/admin/campaigns/' + id + '/close', { method: 'POST', body: {} });
      toast(r.already_closed ? '活动已处于结束状态' : '已结束活动，收回余量 ' + fmtLdc(r.reclaimed_cents));
      refreshCampaign(id);
    } catch (err) { restore(); toast(err.message, 'err'); }
  };
  const del = async (e) => {
    if (deleteBlocked) return;
    if (!confirmAction('确定删除活动「' + c.title + '」？\n奖品、CDK 和领取记录都会一起删除，无法恢复。')) return;
    const restore = busy(e.currentTarget);
    try { await api('/api/admin/campaigns/' + id, { method: 'DELETE' }); toast('已删除'); go('#/'); } catch (err) { restore(); toast(err.message, 'err'); }
  };
  const tabs = [['settings', '设置']];
  if (!isLdc) tabs.push(['prizes', '奖品 · ' + c.stats.prizes_total]);
  if (c.type === 'cdk') tabs.push(['cdks', 'CDK · ' + c.stats.cdks_total]);
  tabs.push(['claims', '领取记录 · ' + c.stats.claims]);

  const statsNodes = [];
  if (isLdc && c.stats.ldc) {
    const ls = c.stats.ldc;
    const abnormalCents = (ls.failed_cents || 0) + (ls.uncertain_cents || 0) + (ls.pending_cents || 0);
    const abnormalCount = (ls.failed_count || 0) + (ls.uncertain_count || 0) + (ls.pending_count || 0);
    const abnormalDetail = [
      ls.failed_count ? '失败 ' + ls.failed_count : null,
      held > 0 ? '含预留 ' + held : null,
      ls.uncertain_count ? '待确认 ' + ls.uncertain_count : null,
      ls.pending_count ? '发放中 ' + ls.pending_count : null,
    ].filter(Boolean).join(' · ') || '无异常';
    const unclaimedCount = Math.max(0, (c.ldc?.count ?? 0) - (c.stats.claims ?? 0));
    statsNodes.push(
      stat('总预算', fmtLdc(ls.total_cents), { sm: true, sub: '共 ' + (c.ldc?.count ?? 0) + ' 份 · 已领 ' + c.stats.claims + ' 份' }),
      stat('已到账', fmtLdc(ls.paid_cents), { sm: true, sub: ls.paid_count + ' 份' }),
      stat('异常/待确认', fmtLdc(abnormalCents), { sm: true, cls: abnormalCount > 0 ? 'warn' : '', sub: abnormalDetail }),
      isClosed
        ? stat('未领/已收回', fmtLdc(ls.reclaimed_cents), {
          sm: true,
          // 为 0 的项不写，免得副文案折成两行
          sub: ['已收回', [
            ls.unclaimed_cents > 0 ? '未领 ' + fmtLdc(ls.unclaimed_cents) : null,
            ls.cancelled_cents > 0 ? '取消 ' + fmtLdc(ls.cancelled_cents) : null,
          ].filter(Boolean).join(' + ')].filter(Boolean).join(' · '),
        })
        : stat('未领/已收回', fmtLdc((ls.unclaimed_cents || 0) + (ls.cancelled_cents || 0)), {
          sm: true,
          sub: '未领 ' + unclaimedCount + ' 份' + (ls.cancelled_count > 0 ? ' · 已取消 ' + ls.cancelled_count + ' 份' : ''),
        }));
  } else {
    statsNodes.push(
      stat('奖品总数', c.stats.prizes_total),
      stat('已领取', c.stats.prizes_claimed),
      stat('剩余', c.stats.prizes_total - c.stats.prizes_claimed));
  }
  if (c.type === 'cdk') statsNodes.push(stat('CDK 已用 / 总数', c.stats.cdks_used + ' / ' + c.stats.cdks_total));

  const publishBlocked = isClosed && !c.published;
  const tabsNav = h('nav.tabs', { 'aria-label': '活动视图' },
    h('span.tabs-ind', { 'aria-hidden': 'true' }),
    ...tabs.map(([k, label]) => h('a', { href: '#/c/' + id + '/' + k, dataset: { tab: k }, onclick: onTabClick }, label)));
  // 原地刷新时沿用原内容容器：旧内容留到新内容就绪再替换
  const content = inPlace ? view.content : h('div.tab-content');
  mount(holder,
    backLink(),
    ldcConfigBanner(ldcConfigured),
    h('div.admin-bar',
      h('h1', c.title),
      h('div.admin-actions',
        h('button.btn', {
          type: 'button',
          class: c.published ? undefined : 'primary',
          disabled: publishBlocked,
          title: publishBlocked ? '已结束的红包活动不可重新发布' : undefined,
          onclick: togglePublish,
        }, c.published ? '取消发布' : '发布'),
        isLdc && !isClosed ? h('button.btn', { type: 'button', onclick: closeCampaign }, '结束并收回余量') : null,
        h('span.del-wrap', { title: deleteBlocked ? '已有领取记录的 LDC 红包活动不可删除，以保留账务审计记录' : undefined },
          h('button.btn.danger', { type: 'button', disabled: deleteBlocked, onclick: del }, '删除')))),
    deleteBlocked ? h('div.del-note', '该 LDC 红包已有领取记录，为保留账务审计不可删除。') : null,
    h('div.chips-row.detail-chips',
      h('span.chip.gold', typeLabel(c.type)),
      isLdc && c.ldc ? h('span.chip.solid', 'LDC ' + (c.ldc.split_mode === 'random' ? '拼手气' : '定额') + ' · ' + fmtLdc(c.ldc.total_cents)) : null,
      isLdc ? h('span.chip', '宽限期 ' + campaignEffectiveHoldMinutes(c) + ' 分钟') : null,
      isLdc && held > 0 ? h('span.chip.gold', '待激活预留 ' + held) : null,
      c.style === 'gacha' ? h('span.chip', '扭蛋机') : null,
      ...chipFor(c),
      isClosed ? h('span.chip.dim', closeReasonLabel(c.close_reason) + ' · ' + fmtTime(c.closed_at)) : null,
      c.min_trust_level ? h('span.chip', '≥ ' + tlLabel(c.min_trust_level)) : null),
    h('div.link-box', h('span', publicUrl), h('button.btn.sm', { type: 'button', onclick: () => copyText(publicUrl, '链接已复制') }, '复制链接'), h('a.btn.sm.ghost', { href: publicUrl, target: '_blank', rel: 'noopener' }, '打开 ↗')),
    h('div.stats', ...statsNodes),
    tabsNav,
    content);
  if (inPlace) Object.assign(view, { c, nav: tabsNav });
  else view = { id, c, tab: null, holder, content, nav: tabsNav, seq: 0 };
  setCrumb(c.title);
  showTab(view, inPlace ? view.tab : tab, { keep: inPlace, force: true });
  // 网络字体晚到会改变标签宽度，到了之后把选中块重新对齐
  if (!inPlace) document.fonts?.ready.then(() => placeTabIndicator(tabsNav, false));
}

function stat(k, v, { sub, cls, sm } = {}) {
  return h('div.stat', { class: cls || undefined },
    h('div.k', k),
    h('div.v', { class: sm ? 'sm' : undefined }, String(v)),
    sub ? h('div.s', sub) : null);
}

function escapeHtmlAttribute(value) {
  return value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
}

function forumCardCode(campaignUrl, cardUrl, title) {
  const href = escapeHtmlAttribute(campaignUrl);
  const src = escapeHtmlAttribute(cardUrl);
  const alt = escapeHtmlAttribute(title + '：点击查看剩余份数和领取状态');
  return `<a href="${href}"><picture><source type="image/svg+xml" srcset="${src} 1x">` +
    `<img src="${src}" width="300" height="400" alt="${alt}"></picture></a>`;
}

function renderForumCard(c) {
  const slug = encodeURIComponent(c.slug);
  const path = '/card/' + slug + '.svg';
  const code = forumCardCode(location.origin + '/c/' + slug, location.origin + path, c.title);
  const field = h('textarea.textarea.mono#forum-card-code', { readOnly: true, value: code });
  const copy = h('button.btn.sm', { type: 'button', onclick: async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      field.focus();
      field.select();
      toast('已选中论坛卡片代码，请手动复制', 'err');
      return;
    }
    toast('论坛卡片代码已复制');
  } }, '复制');
  return h('section.panel', { style: { 'margin-top': '18px' }, 'aria-labelledby': 'forum-card-heading' },
    h('h3#forum-card-heading', '论坛卡片'),
    h('div.form-grid',
      // 预览走后台接口：草稿也能看，而且不吃论坛卡片那 20 秒缓存
      h('div.field', ...[
        h('img', { src: '/api/admin/campaigns/' + c.id + '/card.svg?t=' + Date.now(), width: 240, height: 320, alt: '论坛卡片预览' }),
        ...(c.published ? [] : [h('p.hint', '还没发布：这里只是预览，发布后卡片才能在论坛里显示')]),
      ]),
      h('div.field', h('label', { for: 'forum-card-code' }, '论坛卡片代码'), field, h('div.form-actions', copy))));
}

/* ---------------- 编辑表单 ---------------- */
function renderEditor() {
  document.title = '新建活动 · ' + SITE_NAME;
  const banner = h('div', ldcConfigBanner(ldcConfigured));
  const form = editorForm(null);
  page(backLink(), h('div.admin-bar', h('h1', '新建活动')), banner, form);
  setCrumb('新建活动');
  if (ldcConfigured === null) {
    api('/api/admin/campaigns').then((r) => {
      if (typeof r.ldc_configured === 'boolean') {
        ldcConfigured = r.ldc_configured;
        if (banner.isConnected) mount(banner, ldcConfigBanner(ldcConfigured));
      }
      syncDefaultHold(r);
      if (form.isConnected) form._syncDefaultHold?.(defaultLdcHoldMinutes);
    }).catch(() => { /* 忽略 */ });
  }
}

function editorForm(c) {
  const isNew = !c;
  const isClosed = !isNew && c.closed_at !== null && c.closed_at !== undefined;
  const ldcLocked = !isNew && ((c.stats?.claims ?? 0) > 0 || isClosed);
  const v = c || {
    reward_type: 'prize',
    type: 'riddle',
    style: 'pool',
    title: '',
    slug: '',
    description: '',
    question: '',
    answers: [],
    min_trust_level: 0,
    starts_at: null,
    ends_at: null,
    published: false,
    listed: true,
    ldc: null,
    ldc_hold_minutes: null,
  };
  const rewardRadios = [['prize', '奖品池'], ['ldc', 'LDC 红包']].map(([rt, label]) =>
    h('label', h('input', { type: 'radio', name: 'reward_type', value: rt, checked: (v.reward_type || 'prize') === rt, disabled: !isNew }), label));
  const typeRadios = [['direct', '直接领取'], ['riddle', '谜题'], ['cdk', 'CDK 兑换']].map(([t, label]) =>
    h('label', h('input', { type: 'radio', name: 'type', value: t, checked: v.type === t, disabled: !isNew }), label));
  const styleRadios = [['pool', '胶囊池'], ['gacha', '扭蛋机']].map(([s, label]) =>
    h('label', h('input', { type: 'radio', name: 'style', value: s, checked: (v.style || 'pool') === s }), label));

  const initSplit = v.ldc?.split_mode || 'random';
  const initFixedBasis = 'unit';
  const initAmountStr = v.ldc
    ? (initSplit === 'fixed'
      ? fmtLdcNum(v.ldc.unit_cents ?? Math.floor(v.ldc.total_cents / Math.max(1, v.ldc.count)))
      : fmtLdcNum(v.ldc.total_cents))
    : '';

  const splitRadios = [['random', '拼手气随机'], ['fixed', '普通定额']].map(([m, label]) =>
    h('label', h('input', { type: 'radio', name: 'ldc_split_mode', value: m, checked: initSplit === m, disabled: ldcLocked }), label));
  const basisRadios = [['unit', '按每份'], ['total', '按总计']].map(([b, label]) =>
    h('label', h('input', { type: 'radio', name: 'ldc_fixed_basis', value: b, checked: initFixedBasis === b, disabled: ldcLocked }), label));

  const f = {
    title: h('input.input', { value: v.title, maxlength: '100', required: true, placeholder: '例如：周五谜题 · Steam 游戏' }),
    slug: h('input.input.mono', { value: v.slug, maxlength: '40', placeholder: '留空自动生成', pattern: '[a-z0-9][a-z0-9\\-]{1,39}' }),
    description: h('textarea.textarea', { maxlength: '5000', placeholder: '活动说明、奖品介绍、使用方式等（可选，链接会自动识别）' }, v.description || ''),
    question: h('textarea.textarea', { maxlength: '2000', placeholder: '谜面内容，支持换行' }, v.question || ''),
    answers: h('textarea.textarea', { placeholder: '每行一个可接受的答案' }, (v.answers || []).join('\n')),
    tl: h('select.select', ...[0, 1, 2, 3, 4].map((n) => h('option', { value: String(n), selected: v.min_trust_level === n }, n === 0 ? '不限（TL0 及以上）' : tlLabel(n) + ' 及以上'))),
    starts: h('input.input', { type: 'datetime-local', value: toLocalInput(v.starts_at), disabled: isClosed }),
    ends: h('input.input', { type: 'datetime-local', value: toLocalInput(v.ends_at), disabled: isClosed }),
    published: h('input', { type: 'checkbox', checked: v.published, disabled: isClosed && !v.published }),
    listed: h('input', { type: 'checkbox', checked: v.listed }),
    ldcCount: h('input.input.mono', { type: 'number', min: '1', max: '1000', step: '1', value: v.ldc ? String(v.ldc.count) : '', placeholder: '1 - 1000', disabled: ldcLocked }),
    ldcAmount: h('input.input.mono', { type: 'text', inputmode: 'decimal', autocomplete: 'off', value: initAmountStr, placeholder: '例如：10.00', disabled: ldcLocked }),
    ldcHoldMinutes: h('input.input.mono', {
      type: 'number',
      min: '1',
      max: '1440',
      step: '1',
      value: campaignHoldMinutes(v) != null ? String(campaignHoldMinutes(v)) : '',
      placeholder: '默认 ' + defaultLdcHoldMinutes + ' 分钟',
    }),
  };

  const currentRewardType = () => rewardRadios.find((l) => l.querySelector('input').checked).querySelector('input').value;
  const currentType = () => typeRadios.find((l) => l.querySelector('input').checked).querySelector('input').value;
  const currentSplit = () => splitRadios.find((l) => l.querySelector('input').checked).querySelector('input').value;
  const currentBasis = () => basisRadios.find((l) => l.querySelector('input').checked).querySelector('input').value;

  const amountLabelEl = h('label', '总金额（LDC）');
  const basisSeg = h('div.seg.compact', ...basisRadios);
  const ldcPreview = h('div.ldc-preview.span-2');

  const computeLdc = () => {
    const mode = currentSplit();
    const rawCount = f.ldcCount.value.trim();
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : NaN;
    const validCount = Number.isInteger(count) && count >= 1 && count <= 1000;
    const rawAmount = f.ldcAmount.value.trim();
    const parsedCents = parseLdcInput(rawAmount);
    if (!rawCount && !rawAmount) return { ok: false, empty: true, mode };
    if (!validCount) return { ok: false, mode, err: '红包份数需为 1 至 1000 的整数', focus: f.ldcCount };
    if (parsedCents === null) return { ok: false, mode, err: '请输入有效的正数金额（最多两位小数，最小 0.01 LDC）', focus: f.ldcAmount };
    if (mode === 'fixed') {
      if (currentBasis() === 'unit') {
        const unitCents = parsedCents;
        const totalCents = unitCents * count;
        if (!Number.isSafeInteger(totalCents) || totalCents > LDC_MAX_CENTS) {
          return { ok: false, mode, err: '总金额不能超过 ' + fmtLdc(LDC_MAX_CENTS), focus: f.ldcAmount };
        }
        return { ok: true, mode, count, totalCents, unitCents };
      }
      const totalCents = parsedCents;
      if (totalCents < count) return { ok: false, mode, err: '总金额至少需要 ' + fmtLdc(count) + '（每份 ≥ 0.01 LDC）', focus: f.ldcAmount };
      if (totalCents % count !== 0) return { ok: false, mode, err: '定额模式总金额必须能被份数整除（最小单位 0.01 LDC）', focus: f.ldcAmount };
      return { ok: true, mode, count, totalCents, unitCents: totalCents / count };
    }
    const totalCents = parsedCents;
    if (totalCents < count) return { ok: false, mode, err: '总金额至少需要 ' + fmtLdc(count) + '（确保每份 ≥ 0.01 LDC）', focus: f.ldcAmount };
    return { ok: true, mode, count, totalCents, unitCents: null };
  };

  let prevBasis = initFixedBasis;
  const syncLdcUi = () => {
    const mode = currentSplit();
    const isFixed = mode === 'fixed';
    basisSeg.classList.toggle('hidden', !isFixed);
    amountLabelEl.textContent = isFixed && currentBasis() === 'unit' ? '每份金额（LDC）' : '总金额（LDC）';
    f.ldcAmount.placeholder = isFixed && currentBasis() === 'unit' ? '例如：1.00' : '例如：100.00';
    const calc = computeLdc();
    if (calc.empty) {
      ldcPreview.className = 'ldc-preview span-2';
      ldcPreview.textContent = isFixed
        ? '输入份数与金额后，将实时预览单份与总预算（精确到 0.01 LDC）。'
        : '输入份数与总金额后，将使用二倍均值法预先拆分每份金额（单份 ≥ 0.01 LDC）。';
      return;
    }
    if (!calc.ok) {
      ldcPreview.className = 'ldc-preview warn span-2';
      ldcPreview.textContent = calc.err;
      return;
    }
    ldcPreview.className = 'ldc-preview span-2';
    if (isFixed) {
      ldcPreview.textContent = currentBasis() === 'unit'
        ? '每份 ' + fmtLdc(calc.unitCents) + ' × ' + calc.count + ' 份 = 总预算 ' + fmtLdc(calc.totalCents)
        : '总预算 ' + fmtLdc(calc.totalCents) + ' ÷ ' + calc.count + ' 份 = 每份 ' + fmtLdc(calc.unitCents);
    } else {
      ldcPreview.textContent = '总预算 ' + fmtLdc(calc.totalCents) + ' · 共 ' + calc.count + ' 份 · 均约 ' + fmtLdc(Math.round(calc.totalCents / calc.count)) + '（单份 ≥ 0.01 LDC）';
    }
  };

  basisRadios.forEach((l) => l.querySelector('input').addEventListener('change', () => {
    const nextBasis = currentBasis();
    if (nextBasis !== prevBasis) {
      const rawCount = f.ldcCount.value.trim();
      const count = /^\d+$/.test(rawCount) ? Number(rawCount) : NaN;
      const cents = parseLdcInput(f.ldcAmount.value);
      if (Number.isInteger(count) && count >= 1 && count <= 1000 && cents !== null) {
        if (prevBasis === 'unit' && nextBasis === 'total' && cents * count <= LDC_MAX_CENTS) {
          f.ldcAmount.value = fmtLdcNum(cents * count);
        } else if (prevBasis === 'total' && nextBasis === 'unit' && cents >= count && cents % count === 0) {
          f.ldcAmount.value = fmtLdcNum(cents / count);
        }
      }
      prevBasis = nextBasis;
    }
    syncLdcUi();
  }));
  splitRadios.forEach((l) => l.querySelector('input').addEventListener('change', syncLdcUi));
  f.ldcCount.addEventListener('input', syncLdcUi);
  f.ldcAmount.addEventListener('input', syncLdcUi);

  const holdHintText = (mins) =>
    '收款人尚未登录积分站时保留名额的时长（1 至 1440 分钟）；留空跟随全局默认（当前 ' + mins + ' 分钟），随时可修改。';
  const holdHintEl = h('div.hint', holdHintText(defaultLdcHoldMinutes));

  const ldcOnly = h('div.ldc-panel.span-2',
    h('div.field.span-2',
      h('div.label', 'LDC 红包分配方式'),
      h('div.seg', ...splitRadios),
      ldcLocked ? h('div.hint', isClosed ? '活动已结束，红包金额与份数已锁定。' : '已有用户领取，红包金额与份数已锁定。') : null),
    h('div.field', h('label', '红包份数'), f.ldcCount, h('div.hint', '1 至 1000 份，每人限领 1 份')),
    h('div.field', h('div.field-head', amountLabelEl, basisSeg), f.ldcAmount, h('div.hint', '最多两位小数，单份不少于 0.01 LDC')),
    ldcPreview,
    h('div.field.span-2', h('label', '未激活宽限期（分钟）'), f.ldcHoldMinutes, holdHintEl));

  const riddleOnly = h('div.span-2', { style: { display: 'grid', gap: '18px' } },
    h('div.field', h('label', '谜面'), f.question),
    h('div.field', h('label', '谜底'), f.answers, h('div.hint', '可以写多个答案，每行一个。比较时忽略大小写、全角半角、空格和标点。')));

  const endsPresets = h('div.preset-row',
    ...[['24 小时', 24 * 3600 * 1000], ['72 小时', 72 * 3600 * 1000], ['7 天', 7 * 24 * 3600 * 1000], ['不限时', null]].map(([label, ms]) =>
      h('button.preset-btn', {
        type: 'button',
        disabled: isClosed,
        onclick: () => {
          if (ms === null) { f.ends.value = ''; return; }
          const base = Math.max(Date.now(), fromLocalInput(f.starts.value) ?? 0);
          f.ends.value = toLocalInput(base + ms);
        },
      }, label)));

  const syncMode = () => {
    riddleOnly.classList.toggle('hidden', currentType() !== 'riddle');
    ldcOnly.classList.toggle('hidden', currentRewardType() !== 'ldc');
    syncLdcUi();
  };
  typeRadios.forEach((l) => l.querySelector('input').addEventListener('change', syncMode));
  rewardRadios.forEach((l) => l.querySelector('input').addEventListener('change', syncMode));
  syncMode();

  const save = h('button.btn.primary', { type: 'submit' }, isNew ? '创建活动' : '保存修改');
  const form = h('form.panel', { novalidate: true },
    h('div.form-grid',
      h('div.field.span-2', h('div.label', '奖励模式'), h('div.seg', ...rewardRadios),
        isNew ? h('div.hint', '奖品池：批量导入文本或兑换码逐份发放。LDC 红包：领取后自动向用户的 LINUX DO Credit 账户发款。创建后不能更改。') : null),
      h('div.field.span-2', h('div.label', '领取方式'), h('div.seg', ...typeRadios),
        isNew ? h('div.hint', '直接领取：登录即领。谜题：答对谜底即可领取。CDK 兑换：凭生成的兑换码领取。创建后不能更改。') : null),
      ldcOnly,
      h('div.field.span-2', h('div.label', '奖品样式'), h('div.seg', ...styleRadios), h('div.hint', '胶囊池：每份奖品是一颗胶囊，堆在暗房里。扭蛋机：每份奖品是一颗扭蛋，领取时转动旋钮出蛋、拧开。只影响前台展示，之后也可以改。')),
      h('div.field', h('label', '标题'), f.title),
      h('div.field', h('label', '链接后缀'), f.slug, h('div.hint', '小写字母、数字和短横线，活动页地址为 /c/后缀')),
      h('div.field.span-2', h('label', '活动说明'), f.description),
      riddleOnly,
      h('div.field', h('label', '最低信任等级'), f.tl),
      h('div.field', h('div.label', '可见性'), h('div', { style: { display: 'flex', gap: '18px', 'flex-wrap': 'wrap', 'padding-top': '8px' } },
        h('label.check', f.published, '发布（公开可访问）'),
        h('label.check', f.listed, '在首页列出'))),
      h('div.field', h('label', '开始时间'), f.starts, h('div.hint', isClosed ? '活动已结束，时间配置已锁定' : '留空表示立即开始；开始前谜面不会公开')),
      h('div.field', h('label', '结束时间'), f.ends, endsPresets, h('div.hint', isClosed ? '活动已结束，时间配置已锁定' : '留空表示不限时，领完为止；LDC 红包到期后未领余量自动结算收回'))),
    h('div.form-actions', isNew ? h('a.btn.ghost', { href: '#/' }, '取消') : null, save));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rewardType = currentRewardType();
    const type = currentType();
    const body = {
      title: f.title.value.trim(),
      description: f.description.value,
      min_trust_level: Number(f.tl.value),
      listed: f.listed.checked,
      style: styleRadios.find((l) => l.querySelector('input').checked).querySelector('input').value,
    };
    if (!isClosed) {
      body.starts_at = fromLocalInput(f.starts.value);
      body.ends_at = fromLocalInput(f.ends.value);
      body.published = f.published.checked;
    } else if (c.published && !f.published.checked) {
      body.published = false;
    }
    const slug = f.slug.value.trim();
    if (isNew) {
      body.type = type;
      body.reward_type = rewardType;
      if (slug) body.slug = slug;
    } else if (slug && slug !== c.slug) {
      body.slug = slug;
    }
    if (type === 'riddle') {
      body.question = f.question.value.trim();
      body.answers = f.answers.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    }
    if (!body.title) { toast('请填写标题', 'err'); f.title.focus(); return; }
    if (type === 'riddle' && !body.question) { toast('请填写谜面', 'err'); f.question.focus(); return; }
    if (type === 'riddle' && !body.answers.length) { toast('至少填写一个谜底', 'err'); f.answers.focus(); return; }
    if (!isClosed && body.starts_at && body.ends_at && body.ends_at <= body.starts_at) {
      toast('结束时间要晚于开始时间', 'err');
      return;
    }
    if (rewardType === 'ldc') {
      const rawHold = f.ldcHoldMinutes.value.trim();
      let holdMinutes = null;
      if (rawHold !== '') {
        if (!/^\d+$/.test(rawHold) || Number(rawHold) < 1 || Number(rawHold) > 1440) {
          toast('未激活宽限期需为 1 至 1440 的整数分钟，或留空跟随默认', 'err');
          f.ldcHoldMinutes.focus();
          return;
        }
        holdMinutes = Number(rawHold);
      }
      if (isNew || holdMinutes !== campaignHoldMinutes(c)) {
        body.ldc_hold_minutes = holdMinutes;
      }
    }
    if (rewardType === 'ldc' && (isNew || !ldcLocked)) {
      const calc = computeLdc();
      if (!calc.ok) {
        toast(calc.err || '请完整填写 LDC 红包配置', 'err');
        (calc.focus || f.ldcCount).focus();
        return;
      }
      const changed = isNew || !c.ldc ||
        calc.mode !== c.ldc.split_mode ||
        calc.count !== c.ldc.count ||
        calc.totalCents !== c.ldc.total_cents;
      if (changed) {
        body.ldc_split_mode = calc.mode;
        body.ldc_count = calc.count;
        body.ldc_total_cents = calc.totalCents;
      }
    }
    const restore = busy(save, '保存中…');
    try {
      const res = isNew
        ? await api('/api/admin/campaigns', { method: 'POST', body })
        : await api('/api/admin/campaigns/' + c.id, { method: 'PATCH', body });
      if (typeof res.ldc_configured === 'boolean') ldcConfigured = res.ldc_configured;
      syncDefaultHold(res);
      if (isNew) {
        if (rewardType === 'ldc') {
          toast(type === 'cdk' ? 'LDC 红包已创建，接下来生成 CDK' : 'LDC 红包活动已创建');
          go('#/c/' + res.campaign.id + '/' + (type === 'cdk' ? 'cdks' : 'settings'));
        } else {
          toast('活动已创建，接下来导入奖品');
          go('#/c/' + res.campaign.id + '/prizes');
        }
      } else {
        toast('已保存');
        refreshCampaign(res.campaign.id);
      }
    } catch (err) { restore(); toast(err.message, 'err'); }
  });
  form._syncDefaultHold = (mins) => {
    f.ldcHoldMinutes.placeholder = '默认 ' + mins + ' 分钟';
    holdHintEl.textContent = holdHintText(mins);
  };
  return form;
}

/* ---------------- 奖品 ---------------- */
async function renderPrizes(c, box) {
  const ta = h('textarea.textarea.mono', { placeholder: '每行一份奖品，例如：\nXXXXX-XXXXX-XXXXX\nhttps://example.com/gift/abc', style: { 'min-height': '220px' } });
  const count = h('span.faint', '0 份');
  ta.addEventListener('input', () => { count.textContent = ta.value.split(/\r?\n/).filter((s) => s.trim()).length + ' 份'; });
  const btn = h('button.btn.primary.block', { type: 'button' }, '导入奖品');
  const list = h('div', h('div.skeleton', { style: { height: '200px' } }));
  btn.addEventListener('click', async () => {
    const contents = ta.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!contents.length) { toast('先粘贴奖品内容', 'err'); return; }
    const restore = busy(btn, '导入中…');
    try {
      let added = 0;
      for (let i = 0; i < contents.length; i += 1000) {
        const r = await api('/api/admin/campaigns/' + c.id + '/prizes', { method: 'POST', body: { contents: contents.slice(i, i + 1000) } });
        added += r.added;
      }
      toast('已导入 ' + added + ' 份奖品');
      refreshCampaign(c.id);
    } catch (err) { restore(); toast(err.message, 'err'); }
  });
  mount(box, h('div.split',
    h('div.panel', { style: { display: 'grid', gap: '12px' } }, h('h3', '批量导入'), h('p.faint', { style: { 'font-size': '13px' } }, '每行一份，空行会被忽略，可以重复。领取时按导入顺序发放。'), ta, h('div', { style: { display: 'flex', 'justify-content': 'flex-end' } }, count), btn),
    list));
  let prizes;
  try { ({ prizes } = await api('/api/admin/campaigns/' + c.id + '/prizes')); } catch (e) { mount(list, h('div.empty', e.message)); return; }
  if (!prizes.length) { mount(list, h('div.empty', h('div.big', '奖品池是空的'), h('p', '在左边粘贴奖品，一行一份。'))); return; }
  const onlyUnclaimed = h('input', { type: 'checkbox' });
  const tbody = h('tbody');
  const draw = () => mount(tbody, ...prizes.filter((p) => !onlyUnclaimed.checked || !p.claimed).map((p, idx) => h('tr',
    h('td.num.faint', String(p.id)),
    h('td.wrap-text.mono', p.content),
    h('td', p.claimed ? h('div', h('span.chip.jade', '已领'), h('div.faint', { style: { 'font-size': '12px', 'margin-top': '4px' } }, '@' + (p.claimed_by?.username ?? '?') + ' · ' + fmtTime(p.claimed_at))) : h('span.chip.dim', '未领')),
    h('td', p.claimed ? null : h('button.btn.sm.danger', { type: 'button', onclick: async (e) => {
      if (!confirmAction('删除这份奖品？')) return;
      const restore = busy(e.currentTarget);
      try { await api('/api/admin/campaigns/' + c.id + '/prizes/' + p.id, { method: 'DELETE' }); prizes = prizes.filter((x) => x.id !== p.id); draw(); toast('已删除'); } catch (err) { restore(); toast(err.message, 'err'); }
    } }, '删除')))));
  onlyUnclaimed.addEventListener('change', draw);
  draw();
  mount(list,
    h('div.toolbar', h('label.check', onlyUnclaimed, '只看未领'), h('span.grow'),
      h('button.btn.sm', { type: 'button', onclick: () => download('prizes-' + c.slug + '.csv', toCsv([['id', 'content', 'claimed', 'username', 'claimed_at'], ...prizes.map((p) => [p.id, p.content, p.claimed ? 'yes' : 'no', p.claimed_by?.username ?? '', p.claimed_at ? new Date(p.claimed_at).toISOString() : ''])])) }, '导出 CSV')),
    h('div.table-wrap', h('table.table', h('thead', h('tr', h('th', '#'), h('th', '内容'), h('th', '状态'), h('th', ''))), tbody)));
}

/* ---------------- CDK ---------------- */
async function renderCdks(c, box) {
  const isLdc = c.reward_type === 'ldc';
  const slotTotal = isLdc ? (c.ldc?.count ?? 0) : c.stats.prizes_total;
  const slotLabel = isLdc ? '红包份数' : '奖品数量';
  const n = h('input.input', { type: 'number', min: '1', max: '1000', value: String(Math.max(1, slotTotal - c.stats.cdks_total) || 10) });
  const btn = h('button.btn.primary.block', { type: 'button' }, '生成 CDK');
  const out = h('div');
  const list = h('div', h('div.skeleton', { style: { height: '200px' } }));
  btn.addEventListener('click', async () => {
    const count = Math.floor(Number(n.value));
    if (!(count >= 1 && count <= 1000)) { toast('数量需要在 1 到 1000 之间', 'err'); return; }
    const restore = busy(btn, '生成中…');
    try {
      const { codes } = await api('/api/admin/campaigns/' + c.id + '/cdks', { method: 'POST', body: { count } });
      restore();
      const text = codes.join('\n');
      mount(out, h('div', { style: { display: 'grid', gap: '10px', 'margin-top': '6px' } },
        h('div.notice.warn', h('span.ico', '✨'), h('div', '新生成了 ' + codes.length + ' 个 CDK，可以直接复制发到论坛。')),
        h('textarea.textarea.mono', { readOnly: true, style: { 'min-height': '160px' } }, text),
        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button.btn.sm.gold', { type: 'button', onclick: () => copyText(text, '已复制 ' + codes.length + ' 个 CDK') }, '复制全部'),
          h('button.btn.sm', { type: 'button', onclick: () => download('cdk-' + c.slug + '-' + Date.now() + '.txt', text + '\n') }, '下载 .txt'))));
      loadList();
    } catch (err) { restore(); toast(err.message, 'err'); }
  });
  const warn = c.stats.cdks_total > slotTotal
    ? h('div.notice.warn', h('span.ico', '⚠️'), h('div', 'CDK 数量（' + c.stats.cdks_total + '）多于' + slotLabel + '（' + slotTotal + '），领完后剩下的 CDK 兑换时会提示已领完。'))
    : null;
  mount(box, h('div.split',
    h('div.panel', { style: { display: 'grid', gap: '12px' } },
      h('h3', '生成 CDK'),
      h('p.faint', { style: { 'font-size': '13px' } }, isLdc ? '每个 CDK 只能兑换一次，兑换时自动发放一份 LDC 红包。建议 CDK 数量与红包份数一致。' : '每个 CDK 只能兑换一次，兑换时从奖品池里发一份。建议 CDK 数量与奖品数量一致。'),
      h('div.field', h('label', '数量'), n), btn, out),
    h('div', { style: { display: 'grid', gap: '12px' } }, warn, list)));

  async function loadList() {
    let cdks;
    try { ({ cdks } = await api('/api/admin/campaigns/' + c.id + '/cdks')); } catch (e) { mount(list, h('div.empty', e.message)); return; }
    if (!cdks.length) { mount(list, h('div.empty', h('div.big', '还没有 CDK'), h('p', '在左边生成一批吧。'))); return; }
    const unused = cdks.filter((k) => !k.used);
    const onlyUnused = h('input', { type: 'checkbox' });
    const tbody = h('tbody');
    const draw = () => mount(tbody, ...cdks.filter((k) => !onlyUnused.checked || !k.used).map((k) => h('tr',
      h('td.mono', { style: { 'letter-spacing': '.06em' } }, k.code),
      h('td', k.used ? h('span.chip.jade', '已兑换') : h('span.chip.dim', '未使用')),
      h('td', k.used ? h('div', '@' + (k.used_by?.username ?? '?'), h('div.faint', { style: { 'font-size': '12px' } }, fmtTime(k.used_at))) : null),
      h('td', h('div', { style: { display: 'flex', gap: '6px', 'justify-content': 'flex-end' } },
        h('button.btn.sm.ghost', { type: 'button', onclick: () => copyText(k.code) }, '复制'),
        k.used ? null : h('button.btn.sm.danger', { type: 'button', onclick: async (e) => {
          if (!confirmAction('作废这个 CDK？')) return;
          const restore = busy(e.currentTarget);
          try { await api('/api/admin/campaigns/' + c.id + '/cdks/' + k.id, { method: 'DELETE' }); cdks = cdks.filter((x) => x.id !== k.id); draw(); toast('已作废'); } catch (err) { restore(); toast(err.message, 'err'); }
        } }, '作废'))))));
    onlyUnused.addEventListener('change', draw);
    draw();
    mount(list,
      h('div.toolbar', h('label.check', onlyUnused, '只看未使用'), h('span.grow'),
        h('button.btn.sm.gold', { type: 'button', onclick: () => copyText(unused.map((k) => k.code).join('\n'), '已复制 ' + unused.length + ' 个未使用的 CDK') }, '复制未使用（' + unused.length + '）'),
        h('button.btn.sm', { type: 'button', onclick: () => download('cdk-' + c.slug + '.csv', toCsv([['code', 'used', 'username', 'used_at'], ...cdks.map((k) => [k.code, k.used ? 'yes' : 'no', k.used_by?.username ?? '', k.used_at ? new Date(k.used_at).toISOString() : ''])])) }, '导出 CSV')),
      h('div.table-wrap', h('table.table', h('thead', h('tr', h('th', 'CDK'), h('th', '状态'), h('th', '兑换人'), h('th', ''))), tbody)));
  }
  await loadList();
}

/* ---------------- 领取记录 ---------------- */
async function renderClaims(c, box) {
  mount(box, h('div.skeleton', { style: { height: '200px' } }));
  let claims;
  try { ({ claims } = await api('/api/admin/campaigns/' + c.id + '/claims')); } catch (e) { mount(box, h('div.empty', e.message)); return; }
  if (!claims.length) { mount(box, h('div.empty', h('div.big', '还没有人领取'), h('p', '把活动链接发到论坛吧。'))); return; }
  if (c.reward_type !== 'ldc') {
    mount(box,
      h('div.toolbar', h('span.faint', '共 ' + claims.length + ' 条'), h('span.grow'),
        h('button.btn.sm', { type: 'button', onclick: () => download('claims-' + c.slug + '.csv', toCsv([['user_id', 'username', 'name', 'trust_level', 'prize', 'cdk', 'ip', 'claimed_at'], ...claims.map((x) => [x.user.id, x.user.username, x.user.name ?? '', x.user.trust_level, x.prize_content, x.cdk_code ?? '', x.ip ?? '', new Date(x.claimed_at).toISOString()])])) }, '导出 CSV')),
      h('div.table-wrap', h('table.table',
        h('thead', h('tr', ...['用户', '奖品', c.type === 'cdk' ? 'CDK' : null, 'IP', '时间'].filter(Boolean).map((t) => h('th', t)))),
        h('tbody', ...claims.map((x) => h('tr',
          h('td', h('a', { href: 'https://linux.do/u/' + encodeURIComponent(x.user.username), target: '_blank', rel: 'noopener noreferrer' }, '@' + x.user.username), h('div.faint.sub-meta', (x.user.name ? x.user.name + ' · ' : '') + 'TL' + x.user.trust_level)),
          h('td.wrap-text.mono', x.prize_content),
          c.type === 'cdk' ? h('td.mono', x.cdk_code ?? '') : null,
          h('td.mono.faint', x.ip ?? ''),
          h('td.num.faint', fmtTime(x.claimed_at))))))));
    return;
  }

  const isAbnormal = (x) => ['failed', 'uncertain', 'pending'].includes(x.payout_status);
  const abnormalCount = claims.filter(isAbnormal).length;
  if (abnormalFilterState.campaignId !== c.id) {
    abnormalFilterState = { campaignId: c.id, enabled: false };
  }
  const onlyAbnormal = h('input', { type: 'checkbox', checked: abnormalFilterState.enabled });
  const summaryEl = h('span.faint');
  const tbody = h('tbody');

  const runRetry = async (x, force, btn) => {
    if (force && !confirmAction('警告：该笔发放状态为「待确认」，上游可能已经扣款到账！\n请先在 LINUX DO Credit 后台核对单号 ' + (x.out_trade_no || '') + ' 确认未到账后再继续。\n\n确定要强制重试发放吗？')) return;
    const restore = busy(btn, force ? '强制重试…' : '重试中…');
    try {
      const r = await api('/api/admin/claims/' + x.id + '/retry-payout', { method: 'POST', body: force ? { force: true } : {} });
      const st = r.claim?.payout_status;
      if (r.already_paid || st === 'paid') toast(r.already_paid ? '该记录已到账' : '重试发放成功');
      else toast('重试结果：' + (PAYOUT_STATUS[st]?.label || st || '已更新'), st === 'failed' || st === 'uncertain' ? 'err' : '');
      refreshCampaign(c.id);
    } catch (err) { restore(); toast(err.message, 'err'); }
  };

  const runMarkPaid = async (x, btn) => {
    const input = window.prompt('将 @' + x.user.username + ' 的 ' + fmtLdc(x.amount_cents) + ' 标记为已到账。\n请输入外部流水号 trade_no（可留空）：', x.trade_no || '');
    if (input === null) return;
    const restore = busy(btn, '处理中…');
    try {
      const tradeNo = input.trim();
      const body = tradeNo ? { action: 'mark_paid', trade_no: tradeNo } : { action: 'mark_paid' };
      await api('/api/admin/claims/' + x.id + '/resolve', { method: 'POST', body });
      toast('已标记为已到账');
      refreshCampaign(c.id);
    } catch (err) { restore(); toast(err.message, 'err'); }
  };

  const runCancel = async (x, btn) => {
    const warnPrefix = x.payout_status === 'uncertain' ? '警告：请确认上游确实未扣款后再取消！\n' : '';
    if (!confirmAction(warnPrefix + '确定取消 @' + x.user.username + ' 的 ' + fmtLdc(x.amount_cents) + ' 发放？\n取消后该笔记录不可再发放，金额计入已取消/已收回。')) return;
    const restore = busy(btn, '取消中…');
    try {
      await api('/api/admin/claims/' + x.id + '/resolve', { method: 'POST', body: { action: 'cancel' } });
      toast('已取消发放');
      refreshCampaign(c.id);
    } catch (err) { restore(); toast(err.message, 'err'); }
  };

  const draw = () => {
    abnormalFilterState = { campaignId: c.id, enabled: onlyAbnormal.checked };
    const rows = onlyAbnormal.checked ? claims.filter(isAbnormal) : claims;
    summaryEl.textContent = onlyAbnormal.checked ? '显示 ' + rows.length + ' / ' + claims.length + ' 条' : '共 ' + claims.length + ' 条';
    if (!rows.length) {
      mount(tbody, h('tr', h('td', { colspan: String(c.type === 'cdk' ? 8 : 7) }, h('div.faint', '当前筛选条件下没有记录。'))));
      return;
    }
    mount(tbody, ...rows.map((x) => {
      const st = x.payout_status;
      const actionBtns = [];
      if (st === 'failed') {
        actionBtns.push(
          h('button.btn.sm.primary', { type: 'button', onclick: (e) => runRetry(x, false, e.currentTarget) }, '重试发放'),
          h('button.btn.sm', { type: 'button', onclick: (e) => runMarkPaid(x, e.currentTarget) }, '标记已到账'),
          h('button.btn.sm.danger', { type: 'button', onclick: (e) => runCancel(x, e.currentTarget) }, '取消'));
      } else if (st === 'uncertain') {
        actionBtns.push(
          h('button.btn.sm.danger', { type: 'button', onclick: (e) => runRetry(x, true, e.currentTarget) }, '强制重试'),
          h('button.btn.sm', { type: 'button', onclick: (e) => runMarkPaid(x, e.currentTarget) }, '标记已到账'),
          h('button.btn.sm.danger', { type: 'button', onclick: (e) => runCancel(x, e.currentTarget) }, '取消'));
      } else if (st === 'paid' && x.trade_no) {
        actionBtns.push(h('button.btn.sm.ghost', { type: 'button', onclick: () => copyText(x.trade_no, '流水号已复制') }, '复制流水'));
      }
      return h('tr',
        h('td',
          h('a', { href: 'https://linux.do/u/' + encodeURIComponent(x.user.username), target: '_blank', rel: 'noopener noreferrer' }, '@' + x.user.username),
          h('div.faint.sub-meta', (x.user.name ? x.user.name + ' · ' : '') + 'TL' + x.user.trust_level)),
        h('td.num.mono.ldc-cell', fmtLdc(x.amount_cents)),
        h('td',
          payoutChip(st),
          x.payout_attempts > 1 ? h('div.faint.sub-meta', '尝试 ' + x.payout_attempts + ' 次') : null),
        h('td.wrap-text',
          x.trade_no ? h('div.mono.sub-meta', '流水：' + x.trade_no) : null,
          x.out_trade_no ? h('div.mono.faint.sub-meta', '单号：' + x.out_trade_no) : null,
          x.payout_error || x.payout_error_code
            ? h('div.ldc-err.sub-meta', (x.payout_error_code ? '[' + x.payout_error_code + '] ' : '') + (x.payout_error || ''))
            : null,
          st === 'failed' && x.payout_error_code === 'recipient_not_found' && typeof x.hold_expires_at === 'number'
            ? (x.hold_expires_at <= Date.now()
              ? h('div.ldc-err.sub-meta', '预留已到期，待清理')
              : h('div.faint.sub-meta', '预留至 ' + fmtTime(x.hold_expires_at) + '，到期自动释放'))
            : null,
          x.paid_at ? h('div.faint.sub-meta', '到账 ' + fmtTime(x.paid_at)) : null),
        c.type === 'cdk' ? h('td.mono', x.cdk_code ?? '') : null,
        h('td.mono.faint', x.ip ?? ''),
        h('td.num.faint', fmtTime(x.claimed_at)),
        h('td', actionBtns.length ? h('div.ldc-actions.row-actions', ...actionBtns) : h('span.faint', '—')));
    }));
  };

  onlyAbnormal.addEventListener('change', draw);
  draw();

  const csvRows = () => [
    ['claim_id', 'user_id', 'username', 'name', 'trust_level', 'amount_ldc', 'payout_status', 'out_trade_no', 'trade_no', 'payout_error_code', 'payout_error', 'payout_attempts', 'cdk', 'ip', 'claimed_at', 'paid_at'],
    ...claims.map((x) => [
      x.id, x.user.id, x.user.username, x.user.name ?? '', x.user.trust_level,
      x.amount_cents != null ? fmtLdcNum(x.amount_cents) : '',
      x.payout_status ?? '', x.out_trade_no ?? '', x.trade_no ?? '',
      x.payout_error_code ?? '', x.payout_error ?? '', x.payout_attempts ?? 0,
      x.cdk_code ?? '', x.ip ?? '', new Date(x.claimed_at).toISOString(),
      x.paid_at ? new Date(x.paid_at).toISOString() : '',
    ]),
  ];

  mount(box,
    h('div.toolbar',
      summaryEl,
      h('label.check', onlyAbnormal, '仅看异常/待确认（' + abnormalCount + '）'),
      h('span.grow'),
      h('button.btn.sm.ghost', { type: 'button', onclick: () => refreshCampaign(c.id) }, '刷新'),
      h('button.btn.sm', { type: 'button', onclick: () => download('claims-' + c.slug + '.csv', toCsv(csvRows())) }, '导出 CSV')),
    h('div.table-wrap', h('table.table',
      h('thead', h('tr', ...['用户', '金额', '发放状态', '流水 / 诊断', c.type === 'cdk' ? 'CDK' : null, 'IP', '时间', '操作'].filter(Boolean).map((t) => h('th', t)))),
      tbody)));
}

/* ---------------- 启动 ---------------- */
(async function boot() {
  try {
    const res = await api('/api/me');
    me = res.user;
    applySiteConfig(res.site);
  } catch { me = null; }
  document.title = '管理后台 · ' + SITE_NAME;
  mount(nav, h('a.nav-link', { href: '/' }, '前台'), me ? userMenu(me) : h('a.btn.primary.sm', { href: loginUrl('/admin') }, '登录'));
  if (!me) {
    page(h('div.panel.gate', { style: { 'margin-top': '40px' } }, h('h3', '管理后台需要登录'), h('a.btn.primary.lg', { href: loginUrl('/admin') }, '使用 LINUX DO 登录')));
    return;
  }
  if (!me.is_admin) {
    page(h('div.panel.gate', { style: { 'margin-top': '40px' } },
      h('h3', '你没有管理权限'),
      h('p', '当前账号：@' + me.username + '，LINUX DO 用户 ID：', h('strong.mono', String(me.id))),
      h('p.faint', { style: { 'font-size': '13px' } }, '如果你是站长，把这个 ID 加进配置的 ADMIN_USER_IDS 变量后刷新。')));
    return;
  }
  route();
})();
