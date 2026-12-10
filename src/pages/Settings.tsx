import { useState } from 'react';
import { useStore } from '../store';
import { won, maybeWon, WEEKDAYS, newId } from '../lib/util';
import { Sheet } from '../components/Sheet';
import { toast } from '../components/Toast';
import type { Instructor, Course, Product, Hall, Tier } from '../types';
import { Timetable } from '../components/Timetable';
import { courseTitle, courseMeta } from '../lib/labels';
import { IS_DEMO } from '../lib/mode';

/** 사용 중 / 쉬는 중. 쉬는 항목은 오늘·출석 화면과 선택 목록에서 빠지고, 쉬는 수업은 출석을 받지 않는다. 기록은 남는다. */
function ActiveField({ active, onChange, what }: { active: boolean; onChange: (v: boolean) => void; what: string }) {
  return (
    <div className="field"><label>상태</label>
      <div className="seg"><button aria-pressed={active} onClick={() => onChange(true)}>사용 중</button><button aria-pressed={!active} onClick={() => onChange(false)}>쉬는 중</button></div>
      {!active && <span className="hint">쉬는 {what}은 오늘·출석 화면과 고르는 목록에서 빠져요. 지난 기록과 정산은 그대로 남아요.</span>}
    </div>
  );
}
const off = (x: { active?: boolean }) => x.active === false;

/** 등급 기준: 누적 출석 몇 회부터 그 등급인지. 첫 등급은 0회(처음 온 회원). 원장은 회원 화면에서 등급을 직접 올릴 수도 있다. */
function TierEditor() {
  const s = useStore();
  const [draft, setDraft] = useState<Tier[] | null>(null);
  const [busy, setBusy] = useState(false);
  const tiers = draft ?? s.tiers ?? [];
  const set = (i: number, v: Partial<Tier>) => setDraft(tiers.map((t, j) => (j === i ? { ...t, ...v } : t)));
  const counts = tiers.map((t) => t.minCount);
  const problem = tiers.some((t) => !t.name.trim()) ? '등급 이름을 모두 적어 주세요'
    : counts.some((c, i) => i > 0 && !(c > counts[i - 1])) ? '아래 등급일수록 출석 횟수가 커야 해요' : '';
  const save = async () => {
    if (!draft || problem || busy) return;
    setBusy(true);
    try { await s.saveTiers(draft.map((t, i) => ({ name: t.name.trim(), minCount: i === 0 ? 0 : t.minCount, ...(i > 0 && t.minYears ? { minYears: t.minYears } : {}) }))); setDraft(null); toast('등급 기준을 저장했어요'); } catch { /* 스토어가 알린다 */ } finally { setBusy(false); }
  };
  return (
    <>
      <h2>등급 기준</h2>
      <p className="sub">누적 출석이 이 횟수가 되면 그 등급으로 올라가요. 기간을 적은 등급은 다닌 기간(회원 화면의 처음 온 날부터)도 채워야 해요. 회원 페이지에 보이는 등급이에요. 특정 회원은 회원 화면에서 직접 올릴 수 있어요.</p>
      <div className="list">
        {tiers.map((t, i) => (
          <div className="row tier-edit" key={i}>
            <input className="input" aria-label={`${i + 1}번째 등급 이름`} value={t.name} onChange={(e) => set(i, { name: e.target.value })} />
            {i === 0 ? <span className="sub">처음부터</span>
              : <span className="sub"><label>출석 <input className="input" inputMode="numeric" aria-label={`${t.name} 출석 횟수`} value={t.minCount} onChange={(e) => set(i, { minCount: Number(e.target.value.replace(/\D/g, '')) || 0 })} style={{ width: 64, display: 'inline-block' }} />회</label>
                  {' + '}<label>다닌 지 <input className="input" inputMode="numeric" aria-label={`${t.name} 기간(년)`} placeholder="-" value={t.minYears ?? ''} onChange={(e) => set(i, { minYears: Number(e.target.value.replace(/\D/g, '')) || undefined })} style={{ width: 48, display: 'inline-block' }} />년 이상</label></span>}
            {i > 0 && i === tiers.length - 1 && <button className="btn sm ghost" onClick={() => setDraft(tiers.slice(0, -1))}>빼기</button>}
          </div>
        ))}
      </div>
      <div className="btn-row">
        <button className="btn sm" onClick={() => setDraft([...tiers, { name: '', minCount: (tiers[tiers.length - 1]?.minCount ?? 0) + 10 }])}>등급 추가</button>
        {draft && <button className="btn sm" onClick={() => setDraft(null)}>되돌리기</button>}
        {draft && <button className="btn sm primary" disabled={!!problem || busy} onClick={() => { void save(); }}>{busy ? '저장 중…' : '저장'}</button>}
      </div>
      {draft && problem && <p className="sub" role="alert">{problem}</p>}
    </>
  );
}

/** 강사 특전: 수업을 들을 때 할인율. 현금·이체 결제 넣기에서 '강사 할인' 을 누르면 정가에서 이만큼 깎는다 */
function DiscountEditor() {
  const s = useStore();
  const cur = s.instructorDiscountPct ?? 50;
  const [v, setV] = useState<string | null>(null);
  const n = Number((v ?? '').replace(/\D/g, ''));
  return (
    <>
      <h2>강사 할인</h2>
      <p className="sub">강사가 수업을 들을 때 할인율이에요. 결제 → 현금·이체 결제 넣기에서 '강사 할인' 을 누르면 정가에서 이만큼 깎아 넣어요. 키오스크로 받을 때는 토스 포스에서 할인을 적용해 주세요.</p>
      <div className="btn-row">
        <label className="sub">할인 <input className="input" inputMode="numeric" aria-label="강사 할인율" value={v ?? cur} onChange={(e) => setV(e.target.value)} style={{ width: 64, display: 'inline-block' }} />%</label>
        {v !== null && <button className="btn sm primary" disabled={!(n >= 1 && n <= 100)} onClick={() => { void s.saveInstructorDiscount(n).then(() => { setV(null); toast('강사 할인율을 저장했어요'); }, () => {}); }}>저장</button>}
      </div>
    </>
  );
}

export default function Settings() {
  const s = useStore();
  const [edit, setEdit] = useState<{ kind: 'ins'; v: Instructor } | { kind: 'course'; v: Course } | { kind: 'product'; v: Product } | null>(null);
  const saved = () => { setEdit(null); toast('저장했어요'); };
  const [allCourses, setAllCourses] = useState(false);

  return (
    <>
      {s.needsRealPrices && <div className="notice" role="note">수강권 가격과 강사 정산 조건이 아직 예시값이에요. 실제 값으로 바꿔주세요</div>}
      <h1><small>{s.studioName}</small>설정</h1>

      <h2>수업 시간표</h2>
      <p className="sub">칸을 누르면 수업을 고칠 수 있어요. 시간표에서 안 보이는 수업은 아래 수업 전체 목록에서 찾으세요.</p>
      <Timetable onPick={(c) => setEdit({ kind: 'course', v: { ...c } })} />
      <button className="btn sm ghost" style={{ marginTop: 12 }} aria-expanded={allCourses} onClick={() => setAllCourses((v) => !v)}>{allCourses ? '수업 목록 접기' : `수업 전체 목록 (${s.courses.filter((c) => !c.deleted).length})`}</button>
      {allCourses && (
        <div className="list">
          {s.courses.filter((c) => !c.deleted).sort((a, b) => Number(off(a)) - Number(off(b)) || (a.weekday[0] ?? 9) - (b.weekday[0] ?? 9) || a.startTime.localeCompare(b.startTime)).map((c) => (
            <button className="row" key={c.id} style={off(c) ? { opacity: .6 } : undefined} onClick={() => setEdit({ kind: 'course', v: { ...c } })}>
              <div className="main"><div className="t">{courseTitle(s, c)}</div><div className="d">{c.weekday.map((w) => '일월화수목금토'[w]).join('·')}요일 · {courseMeta(c)}{c.settlementType && ` · 정산 ${c.settlementType === 'RATIO' ? `비율제 ${c.ratioInstructor ?? 0}%` : `타임제 ${won(c.perSessionFee ?? 0)}`}`}{off(c) && ' · 쉬는 중 (시간표·출석에서 빠짐)'}</div></div>
            </button>
          ))}
        </div>
      )}
      <button className="btn sm" style={{ marginTop: 10 }} onClick={() => setEdit({ kind: 'course', v: { id: newId(), name: '', instructorId: s.instructors[0]?.id ?? '', kind: 'GENERAL', hall: 'HUB', level: 'ALL', weekday: [1], startTime: '19:00', durationMin: 80 } })}>수업 추가</button>

      <h2>강사와 정산 기준</h2>
      <div className="list">
        {s.instructors.map((i) => (
          <button className="row" key={i.id} style={off(i) ? { opacity: .6 } : undefined} onClick={() => setEdit({ kind: 'ins', v: { ...i } })}>
            <div className="avatar">{i.name.slice(0, 2)}</div>
            <div className="main"><div className="t">{i.name}</div><div className="d">{i.crew}{off(i) && ' · 쉬는 중'}</div></div>
            <div className="right">{i.settlementType === 'RATIO' ? <><b>{100 - (i.ratioInstructor ?? 0)}:{i.ratioInstructor ?? 0}</b>학원:강사</> : <><b>{won(i.perSessionFee ?? 0)}</b>1타임</>}</div>
          </button>
        ))}
      </div>
      <button className="btn sm" style={{ marginTop: 10 }} onClick={() => setEdit({ kind: 'ins', v: { id: newId(), name: '', settlementType: 'RATIO', ratioInstructor: 50, perSessionFee: 0 } })}>강사 추가</button>

      <h2>수강권 상품 (키오스크 상품명과 똑같이)</h2>
      <p className="sub">키오스크 결제 내역의 상품명이 여기 이름과 같으면 수강권이 자동으로 만들어져요.</p>
      <div className="list">
        {s.products.map((p) => (
          <button className="row" key={p.id} style={off(p) ? { opacity: .6 } : undefined} onClick={() => setEdit({ kind: 'product', v: { ...p } })}>
            <div className="main"><div className="t">{p.name}</div><div className="d">{p.passKind === 'PERIOD' ? `월정액 · ${p.count}회 자유수강 · ${p.periodDays}일` : `${(() => { const c = s.courses.find((x) => x.id === p.courseId); if (c) return courseTitle(s, c) + ' 전용'; const cs = (p.courseIds ?? []).map((id) => s.courses.find((x) => x.id === id)).filter((x): x is NonNullable<typeof x> => !!x); return cs.length ? cs.map((x) => `${x.weekday.map((w) => '일월화수목금토'[w]).join('·')} ${courseTitle(s, x)}`).join(', ') + ' 전용' : '정규 수업 아무거나'; })()} · ${p.count}회 · ${p.periodDays}일`}{p.dropIn && ' · 원데이'}{off(p) && ' · 쉬는 중'}</div></div>
            <div className="right num">{maybeWon(p.price)}</div>
          </button>
        ))}
      </div>
      <button className="btn sm" style={{ marginTop: 10 }} onClick={() => setEdit({ kind: 'product', v: { id: newId(), name: '', passKind: 'COUNT', count: 8, periodDays: 60, price: 180000 } })}>상품 추가</button>

      <TierEditor />

      <DiscountEditor />

      <h2>이 프로토타입이 가정한 것</h2>
      <div className="note">
        <ul>
          <li>토스 POS 결제는 자동으로 들어온다(1분 안, 늦어도 6시간). 엑셀 올리기는 연동이 멈췄을 때만 쓴다.</li>
          <li>토스 결제에는 결제자 이름·번호가 없다. 월 수강권은 데스크가 결제 직후 회원을 고르고, 원데이는 이름만 적는다.</li>
          <li>시간표·강사는 실제 포스터 그대로. 수강권 가격·회차·기간과 강사 정산 조건(전원 50:50)은 아직 받지 못한 예시값.</li>
          <li>정규 회차권은 HUB·LAB 정규 수업 어디서나 쓴다. LAB 첫 타임(PRO Class)은 전문반 월정액만 들어간다.</li>
          <li>HUB 첫 타임은 포스터 띠 문구대로 WarmUp Training LV.0 으로 봤다.</li>
          <li>회차권은 결제일부터 상품에 정한 일수 동안 유효. 전문반은 결제일 +30일, 월 12회, 이월 없음.</li>
          <li>한 회원이 수강권을 여러 개 가지면 그 수업 전용권 → 정규 공통 회차권 → 전문반 월정액, 같은 순위는 만료 임박 순.</li>
          <li>QR 에는 회원 식별값만 넣는다. 이름·연락처는 찍었을 때 화면에서만 보인다.</li>
          {IS_DEMO && <li>지금은 기기(브라우저) 안에만 저장된다. 실제 운영 때는 서버 + 로그인으로 바꾼다.</li>}
        </ul>
      </div>

      {IS_DEMO && <>
        <h2>데이터</h2>
        <div className="btn-row">
          <button className="btn ghost wide" onClick={() => { if (confirm('데모 데이터로 되돌릴까요? 지금 입력한 내용은 지워져요.')) { s.reset().then(() => toast('데모 데이터로 되돌렸어요')); } }}>데모 데이터로 초기화</button>
        </div>
      </>}

      {edit?.kind === 'ins' && (
        <Sheet onClose={() => setEdit(null)} title={edit.v.name ? '강사 수정' : '강사 추가'}>
          <div className="field"><label>이름</label><input className="input" autoFocus value={edit.v.name} onChange={(e) => setEdit({ kind: 'ins', v: { ...edit.v, name: e.target.value } })} /></div>
          <div className="field"><label>장르 · 크루</label><input className="input" value={edit.v.crew ?? ''} onChange={(e) => setEdit({ kind: 'ins', v: { ...edit.v, crew: e.target.value } })} /></div>
          <div className="field"><label>정산 방식</label><div className="seg"><button aria-pressed={edit.v.settlementType === 'RATIO'} onClick={() => setEdit({ kind: 'ins', v: { ...edit.v, settlementType: 'RATIO' } })}>비율제</button><button aria-pressed={edit.v.settlementType === 'PER_SESSION'} onClick={() => setEdit({ kind: 'ins', v: { ...edit.v, settlementType: 'PER_SESSION' } })}>타임제</button></div></div>
          {edit.v.settlementType === 'RATIO' ? (
            <div className="field"><label>강사 비율 (%) · 학원 {100 - (edit.v.ratioInstructor ?? 50)}%</label><input className="input" type="range" min={0} max={100} step={5} value={edit.v.ratioInstructor ?? 50} onChange={(e) => setEdit({ kind: 'ins', v: { ...edit.v, ratioInstructor: Number(e.target.value) } })} style={{ padding: 0, height: 32 }} /><div style={{ fontSize: 28, fontWeight: 800 }}>{100 - (edit.v.ratioInstructor ?? 50)} : {edit.v.ratioInstructor ?? 50}</div></div>
          ) : (
            <div className="field"><label>1타임 금액</label><input className="input" inputMode="numeric" value={edit.v.perSessionFee ?? 0} onChange={(e) => setEdit({ kind: 'ins', v: { ...edit.v, perSessionFee: Number(e.target.value.replace(/\D/g, '')) } })} /></div>
          )}
          <ActiveField what="강사" active={!off(edit.v)} onChange={(v) => setEdit({ kind: 'ins', v: { ...edit.v, active: v } })} />
          <button className="btn primary wide" disabled={!edit.v.name.trim()} onClick={() => { s.upsertInstructor(edit.v).then(saved, () => {}); }}>저장</button>
        </Sheet>
      )}
      {edit?.kind === 'course' && (
        <Sheet onClose={() => setEdit(null)} title={edit.v.name ? '수업 수정' : '수업 추가'}>
          <div className="field"><label>장르 (시간표 검은 띠에 들어가는 글자)</label><input className="input" autoFocus value={edit.v.name} onChange={(e) => setEdit({ kind: 'course', v: { ...edit.v, name: e.target.value } })} /></div>
          <div className="field"><label>강사</label><select className="input" value={edit.v.instructorId} onChange={(e) => setEdit({ kind: 'course', v: { ...edit.v, instructorId: e.target.value } })}>{s.instructors.filter((i) => !off(i) || i.id === edit.v.instructorId).map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></div>
          <div className="grid2">
            <div className="field"><label>홀</label><div className="seg">{(['HUB', 'LAB'] as Hall[]).map((h) => <button key={h} aria-pressed={edit.v.hall === h} onClick={() => setEdit({ kind: 'course', v: { ...edit.v, hall: h } })}>{h}</button>)}</div></div>
            <div className="field"><label>레벨</label><select className="input" value={edit.v.level ?? ''} onChange={(e) => setEdit({ kind: 'course', v: { ...edit.v, level: e.target.value || undefined } })}><option value="">표시 안 함</option>{['0', '1', '2', '3', '4', 'ALL'].map((l) => <option key={l} value={l}>LV.{l}</option>)}</select></div>
          </div>
          <div className="field"><label>요일</label><div className="seg" style={{ flexWrap: 'wrap' }}>{WEEKDAYS.map((w, i) => <button key={w} aria-pressed={edit.v.weekday.includes(i)} onClick={() => setEdit({ kind: 'course', v: { ...edit.v, weekday: !IS_DEMO ? [i] : edit.v.weekday.includes(i) ? edit.v.weekday.filter((x) => x !== i) : [...edit.v.weekday, i].sort() } })}>{w}</button>)}</div></div>
          <div className="grid2">
            <div className="field"><label>시작</label><input className="input" type="time" value={edit.v.startTime} onChange={(e) => setEdit({ kind: 'course', v: { ...edit.v, startTime: e.target.value } })} /></div>
            <div className="field"><label>길이(분)</label><input className="input" inputMode="numeric" value={edit.v.durationMin} onChange={(e) => setEdit({ kind: 'course', v: { ...edit.v, durationMin: Number(e.target.value) || 0 } })} /></div>
          </div>
          <div className="field"><label>종류</label><div className="seg"><button aria-pressed={edit.v.kind === 'GENERAL'} onClick={() => setEdit({ kind: 'course', v: { ...edit.v, kind: 'GENERAL' } })}>일반</button><button aria-pressed={edit.v.kind === 'PRO'} onClick={() => setEdit({ kind: 'course', v: { ...edit.v, kind: 'PRO' } })}>전문반</button></div></div>
          {(() => {
            // 수업별 정산: 비워 두면 강사 기본. 한 강사가 비율제·타임제 수업을 같이 할 때 이 수업만 바꾼다
            const ins = s.instructors.find((i) => i.id === edit.v.instructorId);
            const base = ins ? (ins.settlementType === 'RATIO' ? `비율제 ${ins.ratioInstructor ?? 0}%` : `타임제 ${won(ins.perSessionFee ?? 0)}`) : '';
            const set = (patch: Partial<Course>) => setEdit({ kind: 'course', v: { ...edit.v, ...patch } });
            const st = edit.v.settlementType;
            return (
              <div className="field"><label>정산 방식</label>
                <div className="seg">
                  <button aria-pressed={!st} onClick={() => set({ settlementType: undefined, ratioInstructor: undefined, perSessionFee: undefined })}>강사 기본</button>
                  <button aria-pressed={st === 'RATIO'} onClick={() => set({ settlementType: 'RATIO', ratioInstructor: edit.v.ratioInstructor ?? ins?.ratioInstructor ?? 50, perSessionFee: undefined })}>비율제</button>
                  <button aria-pressed={st === 'PER_SESSION'} onClick={() => set({ settlementType: 'PER_SESSION', perSessionFee: edit.v.perSessionFee ?? ins?.perSessionFee ?? 0, ratioInstructor: undefined })}>타임제</button>
                </div>
                {!st && <p className="sub" style={{ margin: '6px 0 0' }}>강사 설정을 따라요{base && ` (지금 ${base})`}. 이 강사가 수업마다 방식이 다르면 여기서 이 수업만 바꿔 주세요.</p>}
                {st === 'RATIO' && <div style={{ marginTop: 8 }}><label className="sub">강사 비율 (%) · 학원 {100 - (edit.v.ratioInstructor ?? 50)}%</label><input className="input" type="range" min={0} max={100} step={5} value={edit.v.ratioInstructor ?? 50} onChange={(e) => set({ ratioInstructor: Number(e.target.value) })} style={{ padding: 0, height: 32 }} /><div style={{ fontSize: 22, fontWeight: 800 }}>{100 - (edit.v.ratioInstructor ?? 50)} : {edit.v.ratioInstructor ?? 50}</div></div>}
                {st === 'PER_SESSION' && <div style={{ marginTop: 8 }}><label className="sub">1타임 금액</label><input className="input" inputMode="numeric" value={edit.v.perSessionFee ?? 0} onChange={(e) => set({ perSessionFee: Number(e.target.value.replace(/\D/g, '')) })} /></div>}
                {st === 'PER_SESSION' && <div style={{ marginTop: 10 }}>
                  <label className="sub">인원 인센티브 (선택)</label>
                  <div className="seg" style={{ marginTop: 4 }}><button aria-pressed={!edit.v.bonusFrom} onClick={() => set({ bonusFrom: undefined, bonusPerHead: undefined })}>없음</button><button aria-pressed={!!edit.v.bonusFrom} onClick={() => set({ bonusFrom: edit.v.bonusFrom ?? 11, bonusPerHead: edit.v.bonusPerHead ?? 15000 })}>있음</button></div>
                  {!!edit.v.bonusFrom && <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                    <input className="input" inputMode="numeric" style={{ width: 72 }} aria-label="몇 명부터" value={edit.v.bonusFrom} onChange={(e) => set({ bonusFrom: Math.max(2, Number(e.target.value.replace(/\D/g, '')) || 2) })} /><span>명부터 1명당</span>
                    <input className="input" inputMode="numeric" style={{ width: 110 }} aria-label="1명당 금액" value={edit.v.bonusPerHead ?? 0} onChange={(e) => set({ bonusPerHead: Number(e.target.value.replace(/\D/g, '')) })} /><span>원 더하기</span>
                  </div>}
                  {!!edit.v.bonusFrom && <p className="sub" style={{ margin: '6px 0 0' }}>그 날 {edit.v.bonusFrom}명 이상이면 {edit.v.bonusFrom}번째 사람부터 1명당 {won(edit.v.bonusPerHead ?? 0)}을 1타임 금액에 더해요. 예: {edit.v.bonusFrom + 1}명이면 {won(edit.v.perSessionFee ?? 0)} + 2명 × {won(edit.v.bonusPerHead ?? 0)} = {won((edit.v.perSessionFee ?? 0) + 2 * (edit.v.bonusPerHead ?? 0))}</p>}
                </div>}
              </div>
            );
          })()}
          <ActiveField what="수업" active={!off(edit.v)} onChange={(v) => setEdit({ kind: 'course', v: { ...edit.v, active: v } })} />
          <button className="btn primary wide" disabled={!edit.v.name.trim()} onClick={() => { s.upsertCourse(edit.v).then(saved, () => {}); }}>저장</button>
          {s.courses.some((c) => c.id === edit.v.id) && (
            <button className="btn ghost wide" style={{ marginTop: 8 }} onClick={() => {
              if (!confirm('이 수업을 지울까요? 시간표·목록·고르는 칸에서 사라져요. 지난 출석과 정산 기록은 남아요.')) return;
              void s.deleteCourse(edit.v.id).then((r) => {
                if (r.ok) { setEdit(null); toast('수업을 지웠어요'); return; }
                const names = s.products.filter((p) => (p.courseId === edit.v.id || p.courseIds?.includes(edit.v.id)) && p.active !== false).map((p) => p.name).join(', ');
                toast(r.error === 'PRODUCTS' ? `이 수업에 묶인 상품(${names})이 있어요. 상품의 수업을 다른 수업으로 바꾸거나 상품을 쉬게 한 뒤 지워 주세요` : '지우지 못했어요');
              }, () => {});
            }}>수업 지우기</button>
          )}
        </Sheet>
      )}
      {edit?.kind === 'product' && (
        <Sheet onClose={() => setEdit(null)} title={edit.v.name ? '상품 수정' : '상품 추가'}>
          <div className="field"><label>상품명 (키오스크와 동일하게)</label><input className="input" autoFocus value={edit.v.name} onChange={(e) => setEdit({ kind: 'product', v: { ...edit.v, name: e.target.value } })} /></div>
          <div className="field"><label>종류</label><div className="seg"><button aria-pressed={edit.v.passKind === 'COUNT'} onClick={() => setEdit({ kind: 'product', v: { ...edit.v, passKind: 'COUNT' } })}>회차권</button><button aria-pressed={edit.v.passKind === 'PERIOD'} onClick={() => setEdit({ kind: 'product', v: { ...edit.v, passKind: 'PERIOD', courseId: undefined, periodDays: 30 } })}>전문반 월정액</button></div></div>
          {edit.v.passKind === 'COUNT' && (() => {
            const multi = !edit.v.courseId && Array.isArray(edit.v.courseIds);
            const picked = edit.v.courseIds ?? [];
            const list = s.courses.filter((c) => c.kind === 'GENERAL' && (!off(c) || c.id === edit.v.courseId || picked.includes(c.id)));
            return <div className="field"><label>수업</label>
              <select className="input" value={multi ? '__multi' : edit.v.courseId ?? ''} onChange={(e) => { const x = e.target.value; setEdit({ kind: 'product', v: { ...edit.v, courseId: x && x !== '__multi' ? x : undefined, courseIds: x === '__multi' ? (edit.v.courseId ? [edit.v.courseId] : []) : undefined } }); }}>
                <option value="">정규 수업 아무거나</option><option value="__multi">여러 수업 고르기</option>{list.map((c) => <option key={c.id} value={c.id}>{courseTitle(s, c)} · {courseMeta(c)}</option>)}
              </select>
              {multi && <div style={{ marginTop: 8 }}>{list.map((c) => <label key={c.id} className="sub" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 0' }}><input type="checkbox" checked={picked.includes(c.id)} onChange={(e) => setEdit({ kind: 'product', v: { ...edit.v, courseIds: e.target.checked ? [...picked, c.id] : picked.filter((y) => y !== c.id) } })} />{c.weekday.map((w) => '일월화수목금토'[w]).join('·')} {courseTitle(s, c)} · {courseMeta(c)}</label>)}
                <span className="hint">고른 수업에만 쓸 수 있어요. 하나도 안 고르면 정규 수업 아무거나로 저장돼요.</span></div>}
            </div>;
          })()}
          <div className="grid2">
            <div className="field"><label>{edit.v.passKind === 'PERIOD' ? '월 자유수강 횟수' : '회차'}</label><input className="input" inputMode="numeric" value={edit.v.count} onChange={(e) => setEdit({ kind: 'product', v: { ...edit.v, count: Number(e.target.value) || 0 } })} /></div>
            <div className="field"><label>유효 기간(일)</label><input className="input" inputMode="numeric" value={edit.v.periodDays} onChange={(e) => setEdit({ kind: 'product', v: { ...edit.v, periodDays: Number(e.target.value) || 0 } })} /></div>
          </div>
          <div className="field"><label>가격</label><input className="input" inputMode="numeric" value={edit.v.price ?? 0} onChange={(e) => setEdit({ kind: 'product', v: { ...edit.v, price: Number(e.target.value.replace(/\D/g, '')) } })} /></div>
          {edit.v.passKind === 'COUNT' && <div className="field"><label>원데이 (회원 없이 결제만)</label><div className="seg"><button aria-pressed={!edit.v.dropIn} onClick={() => setEdit({ kind: 'product', v: { ...edit.v, dropIn: false } })}>회원 수강권</button><button aria-pressed={!!edit.v.dropIn} onClick={() => setEdit({ kind: 'product', v: { ...edit.v, dropIn: true } })}>원데이</button></div><p className="sub" style={{ margin: '6px 0 0' }}>원데이는 결제가 들어오면 회원 연결 대신 손님 이름만 적어요. 정산은 이 상품의 수업 강사 몫으로 들어가요.</p></div>}
          <div className="field"><label>출석 1회당 강사 추가 페이</label>
            <input className="input" inputMode="numeric" placeholder="없음" value={edit.v.attendBonus ?? ''} onChange={(e) => { const n = Number(e.target.value.replace(/\D/g, '')); setEdit({ kind: 'product', v: { ...edit.v, attendBonus: n || undefined } }); }} />
            <span className="hint">전문반 프리 티켓처럼 이 수강권으로 출석할 때마다 강사에게 더 주는 금액이에요. 비율제·타임제 몫에 더해져요.</span></div>
          <ActiveField what="상품" active={!off(edit.v)} onChange={(v) => setEdit({ kind: 'product', v: { ...edit.v, active: v } })} />
          <button className="btn primary wide" disabled={!edit.v.name.trim()} onClick={() => { s.upsertProduct(edit.v).then(saved, () => {}); }}>저장</button>
        </Sheet>
      )}
    </>
  );
}
