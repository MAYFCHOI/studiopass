/**
 * 배포 뒤에도 인포 태블릿처럼 계속 켜 둔 화면은 예전 화면 그대로 돈다(예전 판정으로 '상품 미확인' 등이 보인다).
 * 몇 분마다, 그리고 화면으로 돌아올 때 index.html 을 다시 받아 번들 이름이 바뀌었으면 새로고침한다.
 * 입력 중이거나 창(시트)이 열려 있으면 미뤘다가 다음 확인 때 한다.
 */
const current = () => { const s = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]'); return s ? new URL(s.src).pathname : null; };
/** 같은 진입점(main-*.js, member-*.js)의 새 번들 이름 */
const bundle = (html: string, mine: string) => { const name = mine.match(/\/assets\/([a-z]+)-/)?.[1]; return name ? html.match(new RegExp(`/assets/${name}-[\\w-]+\\.js`))?.[0] ?? null : null; };
const busy = () => !!document.querySelector('.sheet') || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName ?? '');

export function startAutoUpdate(everyMs = 5 * 60 * 1000) {
  const mine = current(); if (!mine) return; // 개발 서버
  let stale = false;
  const check = async () => {
    if (!stale) {
      try { const r = await fetch(location.pathname, { cache: 'no-store' }); const b = r.ok ? bundle(await r.text(), mine) : null; stale = !!b && b !== mine; } catch { return; }
    }
    if (stale && !busy()) location.reload();
  };
  setInterval(() => { void check(); }, everyMs);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void check(); });
}
