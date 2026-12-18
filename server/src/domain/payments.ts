// server/src/domain/payments.ts
import type { Db } from '../db.js';
import { newId, nowIso, kstDate, addDays, normalizePhone } from '../util.js';
import { audit } from '../audit.js';
export type PaymentInput = { source: 'KIOSK' | 'MANUAL'; externalId?: string | null; paidAt: string; amount: number; payerName?: string | null; payerPhone?: string | null; productName: string; status?: 'APPROVED' | 'CANCELLED' };
type ProductRow = { id: string; name: string; course_id: string | null; pass_kind: 'COUNT' | 'PERIOD'; count: number; period_days: number; drop_in: number; price: number };
type OnPass = (memberId: string, passId: string, staffId: string | null) => void;
export class PassInUseError extends Error { constructor(public used: number) { super(`pass used ${used} times`); } }
/** 연결할 수 없는 결제: 취소된 결제(PAYMENT_CANCELLED). 출석에 쓰인 수강권을 다른 회원으로 옮기려 하면 PassInUseError. */
export class AssignError extends Error { constructor(public code: 'PAYMENT_CANCELLED') { super(code); } }
/** 환불 행이 원 결제를 찾는 기간(일). */
export const REFUND_MATCH_DAYS = 30;

const squash = (s: string) => (s ?? '').replace(/\s+/g, '').toLowerCase();
export function findProduct(db: Db, name: string) {
  const all = db.prepare('select id,name,course_id,pass_kind,count,period_days,drop_in,price from products where active=1').all() as ProductRow[];
  const n = squash(name);
  if (!n) return undefined;
  // 띄어쓰기나 대소문자만 다른 이름("정규 클래스  1회권" / "정규클래스 1회권", "Yeni Cho 1Day" / "YENI CHO 1DAY")은 같은 상품으로 본다.
  const exact = all.find((p) => squash(p.name) === n);
  if (exact) return exact;
  return all.filter((p) => squash(p.name) && n.includes(squash(p.name))).sort((a, b) => squash(b.name).length - squash(a.name).length)[0];
}
/** 키오스크가 한 번에 여러 상품을 결제하면 상품명이 "A + B" 로 온다. 조각이 2개 이상이면 조각마다 찾은 상품(못 찾으면 undefined). */
export function comboParts(db: Db, name: string): (ProductRow | undefined)[] | null {
  const parts = (name ?? '').split('+').map((x) => x.trim()).filter(Boolean);
  return parts.length < 2 ? null : parts.map((x) => findProduct(db, x));
}
/** 묶음 결제의 조각이 모두 상품으로 찾아지면 그 상품들(수강권을 상품마다 만든다). 아니면 null(예전처럼 이름 하나로 찾는다). */
export function splitProducts(db: Db, name: string): ProductRow[] | null {
  const prods = comboParts(db, name);
  return prods && prods.every(Boolean) ? (prods as ProductRow[]) : null;
}
/** 원데이 결제인가: 묶음이면 찾은 조각이 모두 원데이일 때. */
export function isDropIn(db: Db, name: string) {
  const parts = comboParts(db, name)?.filter(Boolean);
  return parts?.length ? parts.every((x) => x!.drop_in) : !!findProduct(db, name)?.drop_in;
}
/** 묶음 결제 금액 나누기: 찾은 조각은 정가, 못 찾은 조각은 남는 돈을 똑같이 나눈 값을 기준으로 비율을 낸다. */
export function comboAmounts(amount: number, parts: (ProductRow | undefined)[]) {
  // 웜업처럼 수강권이 안 생기는 조각은 정가 그대로 떼고(3만원), 남는 돈을 나머지 조각에 나눈다.
  // 키오스크 가격과 등록된 정가가 달라도(SPECIAL 15만원 / 등록 11만원) 웜업 몫이 부풀지 않는다.
  const fixed = parts.map((x) => (x && passless(x) && x.price > 0 ? x.price : null));
  const fixedSum = fixed.reduce<number>((n, x) => n + (x ?? 0), 0);
  const others = parts.filter((_, i) => fixed[i] === null);
  if (!others.length || fixedSum > amount) return ratioAmounts(amount, parts);
  const rest = ratioAmounts(amount - fixedSum, others);
  let k = 0;
  return fixed.map((x) => x ?? rest[k++]);
}
function ratioAmounts(amount: number, parts: (ProductRow | undefined)[]) {
  const known = parts.reduce((n, x) => n + (x?.price ?? 0), 0);
  const unknown = parts.filter((x) => !x).length;
  const rest = unknown ? Math.max(0, amount - known) / unknown : 0;
  return splitAmount(amount, parts.map((x) => (x ? x.price : rest)));
}
/** 수강권을 만들지 않는 상품: 원데이 전부(1 TICKET, 웜업). 회원에게 연결되거나 묶음으로 결제해도 출석 쿠폰이 되지 않고 원데이로 정산된다. */
export const passless = (p: Pick<ProductRow, 'drop_in'>) => !!p.drop_in;
/** 결제로 만들 수강권: 묶음이면 정가 비율로 나눈 몫 중 수강권을 만드는 상품만(웜업 몫은 원데이 정산으로 간다). 찾는 상품이 없으면 null. */
function passPlan(db: Db, name: string, amount: number): { prod: ProductRow; price: number }[] | null {
  const parts = comboParts(db, name);
  // 묶음에 등록 안 된 상품(학원이 따로 관리하는 넘버스 클래스 등)이 섞여도 찾은 상품의 수강권은 만든다.
  // 못 찾은 조각은 남는 돈을 나눈 몫만 가져가고 수강권은 없다. 하나도 못 찾았을 때만 이름 하나로 찾는다.
  const exact = parts && !parts.every(Boolean) ? db.prepare('select 1 from products where active=1 and name=?').get(name) : null;
  if (parts && !exact && parts.some(Boolean)) {
    const prices = comboAmounts(amount, parts);
    return parts.flatMap((prod, i) => (prod && !passless(prod) ? [{ prod, price: prices[i] }] : []));
  }
  const prod = findProduct(db, name); if (!prod) return null;
  return passless(prod) ? [] : [{ prod, price: amount }];
}
/** 상품에 수업이 없는 원데이(웜업)의 수업: 결제한 날(KST) 요일의 수업 중 이름이나 띠 문구가 상품 이름과 같은 것(WARM UP TRAINING ↔ WarmUp Training). */
export function namedCourse(db: Db, productName: string, paidAt: string): string | null {
  const n = squash(productName); if (!n) return null;
  const wd = new Date(kstDate(new Date(paidAt)) + 'T00:00:00Z').getUTCDay();
  const rows = db.prepare('select id, name, note from courses where weekday=? and active=1 and deleted_at is null order by start_time').all(wd) as { id: string; name: string; note: string | null }[];
  return rows.find((c) => squash(c.note ?? '') === n || squash(c.name) === n)?.id ?? null;
}
/** 결제액을 상품 정가 비율로 나눈다(나머지는 마지막 상품). 정가 합이 0이면 똑같이 나눈다. */
export function splitAmount(amount: number, prices: number[]) {
  const sum = prices.reduce((a, b) => a + b, 0);
  const out = prices.map((x) => Math.round(sum > 0 ? (amount * x) / sum : amount / prices.length));
  out[out.length - 1] = amount - out.slice(0, -1).reduce((a, b) => a + b, 0);
  return out;
}
const insertPass = (db: Db, paymentId: string, memberId: string, prod: ProductRow, from: string, price: number) => {
  const id = newId();
  db.prepare('insert into passes(id,member_id,product_id,course_id,kind,total_count,remaining,valid_from,valid_to,payment_id,price,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, memberId, prod.id, prod.course_id, prod.pass_kind, prod.count, prod.count, from, addDays(from, prod.period_days), paymentId, price, nowIso());
  return id;
};
/** 수강권을 만들고 첫 수강권 id 를 돌려준다(결제의 pass_id). 묶음 결제면 상품마다 하나씩 만든다(passes.payment_id 로 묶인다). */
function createPass(db: Db, paymentId: string, memberId: string, productName: string, paidAt: string, amount: number) {
  const from = kstDate(new Date(paidAt));
  const plan = passPlan(db, productName, amount);
  if (!plan?.length) return null;
  return plan.map((x) => insertPass(db, paymentId, memberId, x.prod, from, x.price))[0];
}
/** 결제로 만든 수강권 전부(묶음 결제면 여러 개). */
const paymentPasses = (db: Db, paymentId: string, passId: string) =>
  [...new Set([passId, ...(db.prepare('select id from passes where payment_id=?').all(paymentId) as { id: string }[]).map((x) => x.id)])];
const usedCount = (db: Db, paymentId: string, passId: string) =>
  paymentPasses(db, paymentId, passId).reduce((n, id) => n + (db.prepare('select count(*) n from attendances where pass_id=? and cancelled_at is null').get(id) as { n: number }).n, 0);
const deletePasses = (db: Db, paymentId: string, passId: string) => {
  for (const id of paymentPasses(db, paymentId, passId)) { db.prepare('delete from attendances where pass_id=?').run(id); db.prepare('delete from passes where id=?').run(id); }
};

/**
 * 결제를 회원에게 연결하고 수강권을 만든다. onPass 는 수강권이 새로 생기거나 다른 회원에게 옮겨졌을 때 불린다
 * (트랜잭션 안에서 불리므로 부작용은 호출 쪽이 미뤄야 한다).
 * - 이미 같은 회원 수강권이 있으면 그대로 돌려준다(두 번 눌러도 하나).
 * - 다른 회원으로 바꾸면 수강권을 새 회원에게 옮긴다. 출석에 쓰인 수강권이면 PassInUseError.
 * - 취소된 결제는 AssignError('PAYMENT_CANCELLED').
 */
export function assignPayment(db: Db, paymentId: string, memberId: string, staffId: string | null, onPass?: OnPass) {
  return db.transaction((): { passId: string | null; moved?: boolean } => {
    const p = db.prepare('select * from payments where id=?').get(paymentId) as any;
    if (!p) return { passId: null };
    if (p.status !== 'APPROVED') throw new AssignError('PAYMENT_CANCELLED');
    if (p.pass_id) {
      if (p.member_id === memberId) return { passId: p.pass_id };
      const used = usedCount(db, p.id, p.pass_id);
      if (used > 0) throw new PassInUseError(used);
      for (const id of paymentPasses(db, p.id, p.pass_id)) db.prepare('update passes set member_id=? where id=?').run(memberId, id);
      db.prepare('update payments set member_id=? where id=?').run(memberId, p.id);
      audit(db, staffId, 'payment.reassign', 'payment', p.id, { from: p.member_id, to: memberId, passId: p.pass_id });
      onPass?.(memberId, p.pass_id, staffId);
      return { passId: p.pass_id, moved: true };
    }
    const passId = createPass(db, p.id, memberId, p.product_name, p.paid_at, p.amount);
    db.prepare('update payments set member_id=?, pass_id=? where id=?').run(memberId, passId, p.id);
    audit(db, staffId, 'payment.assign', 'payment', p.id, { memberId, passId });
    if (passId) onPass?.(memberId, passId, staffId);
    return { passId };
  })();
}

/** 회원 연결 풀기(인포가 잘못 연결했을 때). 수강권이 출석에 쓰였으면 막는다. 안 쓴 수강권은 지운다. */
export function unassignPayment(db: Db, paymentId: string, staffId: string | null) {
  return db.transaction(() => {
    const p = db.prepare('select id, member_id, pass_id from payments where id=?').get(paymentId) as { id: string; member_id: string | null; pass_id: string | null } | undefined;
    if (!p || !p.member_id) return false;
    const passes = p.pass_id ? paymentPasses(db, p.id, p.pass_id) : (db.prepare('select id from passes where payment_id=?').all(p.id) as { id: string }[]).map((x) => x.id);
    const used = passes.reduce((n, id) => n + (db.prepare('select count(*) n from attendances where pass_id=? and cancelled_at is null').get(id) as { n: number }).n, 0);
    if (used > 0) throw new PassInUseError(used);
    for (const id of passes) { db.prepare('delete from attendances where pass_id=?').run(id); db.prepare('delete from passes where id=?').run(id); }
    db.prepare('update payments set member_id=null, pass_id=null where id=?').run(p.id);
    audit(db, staffId, 'payment.unassign', 'payment', p.id, { from: p.member_id, removedPasses: passes });
    return true;
  })();
}

export type IngestResult = { added: number; dup: number; matched: number; cancelled: number; cancelFailed: number; refundUnmatched: number; refundSuggested: number; batchId: string; dupBatches: { batchId: string; count: number }[] };

/**
 * 키오스크 행 적재. 같은 승인번호가 다시 오면 중복으로 센다. 단, 나중 행이 취소(환불)이고 저장된 결제가 승인 상태면
 * 그 결제를 취소한다(cancelled). 수강권이 이미 출석에 쓰였으면 승인 상태로 두고 cancelFailed 로 세며 확인 필요(REFUND_IN_USE)에 올린다.
 * 승인번호가 다른 환불 행은 자동으로 취소하지 않는다(가족이 번호를 같이 쓰면 남의 수강권을 지울 수 있고, 취소는 되돌릴 수 없다).
 * 같은 전화·금액·상품의 30일 안 승인 결제 중 후보가 하나로 좁혀지면 REFUND_SUGGESTED(refund_suggested_of)로,
 * 아니면 REFUND_UNMATCHED 로 확인 필요에 올린다. 사람이 linkRefund 로 확정한다.
 */
export function ingestPayments(db: Db, rows: PaymentInput[], staffId: string | null, onPass?: OnPass, opts: { batchId?: string } = {}) {
  const batchId = opts.batchId ?? newId();
  return db.transaction((): IngestResult => {
    let added = 0, dup = 0, matched = 0, cancelled = 0, cancelFailed = 0, refundUnmatched = 0, refundSuggested = 0;
    const seen = new Set<string>();
    const dupBatches = new Map<string, number>();
    const refunds: { id: string; phone: string; r: PaymentInput }[] = [];
    const extIds = new Map<string, number>();
    for (const r of rows) if (r.externalId) extIds.set(r.externalId, (extIds.get(r.externalId) ?? 0) + 1);
    const markInUse = (id: string) => db.prepare("update payments set review='REFUND_IN_USE' where id=?").run(id);
    for (const r of rows) {
      const phone = normalizePhone(r.payerPhone);
      const key = r.externalId ? 'x:' + r.externalId : `k:${phone}|${r.paidAt}|${r.amount}`;
      const existing = r.externalId
        ? db.prepare('select id, import_batch_id from payments where external_id=?').get(r.externalId)
        : db.prepare('select id, import_batch_id from payments where external_id is null and payer_phone=? and paid_at=? and amount=?').get(phone, r.paidAt, r.amount);
      if (seen.has(key) || existing) {
        const stored = r.status === 'CANCELLED' && r.externalId
          ? db.prepare("select id, payer_phone, amount from payments where external_id=? and status='APPROVED'").get(r.externalId) as { id: string; payer_phone: string; amount: number } | undefined
          : undefined;
        if (!stored) {
          dup++;
          const b = (existing as { import_batch_id: string | null } | undefined)?.import_batch_id;
          if (b && b !== batchId) dupBatches.set(b, (dupBatches.get(b) ?? 0) + 1);
          continue;
        }
        // 같은 승인번호인데 전화(둘 다 있을 때)나 금액이 다르면 자동 취소하지 않고 환불 행을 제안으로 남긴다.
        // 승인번호는 유일 색인이라 환불 행은 '<번호>#R' 로 저장한다(같은 파일을 다시 올리면 중복).
        if ((phone && stored.payer_phone && phone !== stored.payer_phone) || Math.round(r.amount) !== stored.amount) {
          const ext = r.externalId + '#R';
          if (db.prepare('select 1 from payments where external_id=?').get(ext)) { dup++; continue; }
          db.prepare("insert into payments(id,source,external_id,paid_at,amount,payer_name,payer_phone,product_name,status,created_by,created_at,import_batch_id,review,refund_suggested_of) values(?,?,?,?,?,?,?,?,'CANCELLED',?,?,?,'REFUND_SUGGESTED',?)")
            .run(newId(), r.source, ext, r.paidAt, Math.round(r.amount), r.payerName ?? null, phone, r.productName, staffId, nowIso(), batchId, stored.id);
          added++; refundSuggested++;
          continue;
        }
        try { cancelPayment(db, stored.id, staffId); cancelled++; } catch (e) {
          if (!(e instanceof PassInUseError)) throw e;
          markInUse(stored.id); cancelFailed++;
        }
        continue;
      }
      seen.add(key);
      const id = newId();
      // Only the whitelisted fields above are stored; a client-sent raw kiosk row is ignored (raw_json stays null).
      db.prepare('insert into payments(id,source,external_id,paid_at,amount,payer_name,payer_phone,product_name,status,created_by,created_at,import_batch_id) values(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, r.source, r.externalId ?? null, r.paidAt, Math.round(r.amount), r.payerName ?? null, phone, r.productName, r.status ?? 'APPROVED', staffId, nowIso(), batchId);
      added++;
      // A refund whose approval number appears only once in this file is matched after every approval row is in.
      if (r.status === 'CANCELLED') { if (!r.externalId || extIds.get(r.externalId) === 1) refunds.push({ id, phone, r }); continue; }
      // 원데이 상품(회원 없이 결제만)은 결제에 표시해 둔다: 확인 필요에 회원 연결로 올리지 않고, 정산은 수업 강사 몫으로 센다.
      if (isDropIn(db, r.productName)) db.prepare('update payments set drop_in=1 where id=?').run(id);
      if (!phone) continue;
      const m = db.prepare('select id from members where phone=? and erased_at is null').all(phone) as { id: string }[];
      if (m.length === 1) { assignPayment(db, id, m[0].id, staffId, onPass); matched++; }
    }
    for (const f of refunds) {
      const cands = f.phone ? db.prepare(`select id, pass_id, member_id, payer_name from payments where status='APPROVED' and payer_phone=? and amount=? and product_name=? and id<>?
          and julianday(paid_at) between julianday(?) - ? and julianday(?) and id not in (select refund_of from payments where refund_of is not null) order by paid_at desc`)
        .all(f.phone, Math.round(f.r.amount), f.r.productName, f.id, f.r.paidAt, REFUND_MATCH_DAYS, f.r.paidAt) as { id: string; pass_id: string | null; member_id: string | null; payer_name: string | null }[] : [];
      const pick = suggestOriginal(db, cands, f.r.payerName);
      if (pick) {
        db.prepare("update payments set review='REFUND_SUGGESTED', refund_suggested_of=? where id=?").run(pick, f.id);
        refundSuggested++;
      } else {
        db.prepare("update payments set review='REFUND_UNMATCHED' where id=?").run(f.id);
        refundUnmatched++;
      }
    }
    return { added, dup, matched, cancelled, cancelFailed, refundUnmatched, refundSuggested, batchId, dupBatches: [...dupBatches].map(([batchId, count]) => ({ batchId, count })).sort((a, b) => b.count - a.count) };
  })();
}
/**
 * 환불 행의 원 결제 후보를 하나로 좁힌다(없으면 null). 후보(최근 순) 중 출석 없는 것을 먼저 보고, 없으면 전부를 본다.
 * 그 후보가 모두 한 회원(또는 모두 미연결) 것이면 가장 최근 것, 여러 회원이면 결제자 이름이 환불 행과 같은 것이 정확히 하나일 때 그것.
 */
function suggestOriginal(db: Db, cands: { id: string; pass_id: string | null; member_id: string | null; payer_name: string | null }[], payerName?: string | null) {
  if (!cands.length) return null;
  const free = cands.filter((x) => !x.pass_id || usedCount(db, x.id, x.pass_id) === 0);
  const pool = free.length ? free : cands;
  if (new Set(pool.map((x) => x.member_id ?? '')).size === 1) return pool[0].id;
  const name = (payerName ?? '').trim();
  const same = name ? pool.filter((x) => (x.payer_name ?? '').trim() === name) : [];
  return same.length === 1 ? same[0].id : null;
}
export function cancelPayment(db: Db, paymentId: string, staffId: string | null) {
  db.transaction(() => {
    const p = db.prepare('select id, pass_id, status from payments where id=?').get(paymentId) as { id: string; pass_id: string | null; status: string } | undefined;
    if (!p || p.status === 'CANCELLED') return;
    if (p.pass_id) {
      const used = usedCount(db, p.id, p.pass_id);
      if (used > 0) throw new PassInUseError(used);
      deletePasses(db, p.id, p.pass_id);
    }
    db.prepare("update payments set status='CANCELLED', pass_id=null, review=null where id=?").run(p.id);
    audit(db, staffId, 'payment.cancel', 'payment', p.id);
  })();
}
/**
 * 확인 필요의 환불 행(REFUND_UNMATCHED / REFUND_SUGGESTED, 아직 원 결제 없음)에 원 결제를 확정한다: 원 결제를 취소하고 표시를 지운다.
 * 사람이 고른 원 결제만 취소된다(제안은 제안일 뿐).
 */
export function linkRefund(db: Db, refundId: string, originalId: string, staffId: string | null) {
  return db.transaction((): 'OK' | 'NOT_FOUND' | 'NOT_REFUND' | 'NOT_APPROVED' => {
    const f = db.prepare('select status, review, refund_of from payments where id=?').get(refundId) as { status: string; review: string | null; refund_of: string | null } | undefined;
    const o = db.prepare('select status from payments where id=?').get(originalId) as { status: string } | undefined;
    if (!f) return 'NOT_FOUND';
    if (f.status !== 'CANCELLED' || (f.review !== 'REFUND_UNMATCHED' && f.review !== 'REFUND_SUGGESTED') || f.refund_of) return 'NOT_REFUND';
    if (!o || o.status !== 'APPROVED') return 'NOT_APPROVED';
    cancelPayment(db, originalId, staffId); // PassInUseError goes to the caller
    db.prepare('update payments set review=null, refund_of=?, refund_suggested_of=null where id=?').run(originalId, refundId);
    audit(db, staffId, 'payment.refund_link', 'payment', refundId, { originalId });
    return 'OK';
  })();
}
/** 원데이 손님 이름만 적는다(회원 등록 없이). 회원에게 연결된 결제는 회원 이름을 쓰므로 건드리지 않는다. */
/**
 * 원데이 상품을 저장했을 때, 그 상품 이름으로 이미 들어와 있고 아직 아무 회원에게도 연결되지 않은 결제를 원데이로 표시한다
 * (POS 에 상품을 먼저 만들고 앱 상품은 나중에 등록한 경우). 바뀐 결제 수를 돌려준다.
 */
export function markDropInPayments(db: Db, productId: string) {
  const open = db.prepare("select id, product_name from payments where status='APPROVED' and drop_in=0 and member_id is null and pass_id is null").all() as { id: string; product_name: string }[];
  const mark = db.prepare('update payments set drop_in=1 where id=?');
  let n = 0;
  for (const p of open) if (findProduct(db, p.product_name)?.id === productId) { mark.run(p.id); n++; }
  return n;
}
export type PaymentEdit = { productName?: string; amount?: number; method?: string | null; paidAt?: string; courseId?: string | null; payerName?: string };
export type EditError = 'NOT_FOUND' | 'CANCELLED' | 'KIOSK';
/**
 * 직접 넣은 결제(현금·이체) 고치기: 상품·금액·받은 방법·받은 날·원데이 수업·손님 이름.
 * - 상품이나 받은 날이 바뀌면 수강권을 새로 만든다(회원에게 연결된 결제). 그 수강권으로 출석했으면 PassInUseError.
 * - 금액만 바뀌면 수강권 가격만 고친다(출석했어도 된다, 정산 1회 금액이 같이 바뀐다).
 * - 키오스크 결제는 토스가 보낸 값이라 고치지 않는다(KIOSK).
 */
export function editPayment(db: Db, paymentId: string, e: PaymentEdit, staffId: string | null) {
  return db.transaction((): { ok: true; passId: string | null } | { ok: false; error: EditError } => {
    const p = db.prepare('select * from payments where id=?').get(paymentId) as any;
    if (!p) return { ok: false, error: 'NOT_FOUND' };
    if (p.status !== 'APPROVED') return { ok: false, error: 'CANCELLED' };
    if (p.source !== 'MANUAL') return { ok: false, error: 'KIOSK' };
    const product = e.productName?.trim() || p.product_name;
    const amount = e.amount === undefined ? p.amount : Math.round(e.amount);
    const paidAt = e.paidAt ? new Date(e.paidAt).toISOString() : p.paid_at;
    const method = e.method === undefined ? p.method : e.method;
    const remake = product !== p.product_name || kstDate(new Date(paidAt)) !== kstDate(new Date(p.paid_at));
    let passId: string | null = p.pass_id;
    if (passId && remake) {
      const used = usedCount(db, p.id, passId);
      if (used > 0) throw new PassInUseError(used);
      deletePasses(db, p.id, passId); passId = null;
    }
    const drop = isDropIn(db, product) ? 1 : 0;
    // 원데이 수업은 회원 없는 원데이에만 둔다. 상품이 바뀌면 예전 수업은 버리고 새로 고른 값만 쓴다
    const courseId = drop && !p.member_id ? (e.courseId !== undefined ? e.courseId : product === p.product_name ? p.course_id : null) : null;
    const payer = e.payerName !== undefined && !p.member_id ? (e.payerName.trim() || null) : p.payer_name;
    db.prepare('update payments set product_name=?, amount=?, paid_at=?, method=?, drop_in=?, course_id=?, payer_name=?, pass_id=? where id=?')
      .run(product, amount, paidAt, method ?? null, drop, courseId, payer, passId, p.id);
    if (p.member_id && !passId) {
      passId = createPass(db, p.id, p.member_id, product, paidAt, amount);
      db.prepare('update payments set pass_id=? where id=?').run(passId, p.id);
    } else if (passId && amount !== p.amount) {
      const ids = paymentPasses(db, p.id, passId);
      const plan = passPlan(db, product, amount) ?? [];
      ids.forEach((id) => {
        const pid = (db.prepare('select product_id from passes where id=?').get(id) as { product_id: string } | undefined)?.product_id;
        const hit = plan.find((x) => x.prod.id === pid);
        db.prepare('update passes set price=? where id=?').run(hit ? hit.price : ids.length === 1 ? amount : Math.round(amount / ids.length), id);
      });
    }
    audit(db, staffId, 'payment.edit', 'payment', p.id, { from: { product: p.product_name, amount: p.amount, paidAt: p.paid_at, method: p.method, courseId: p.course_id }, to: { product, amount, paidAt, method, courseId }, remade: remake && !!p.member_id });
    return { ok: true, passId };
  })();
}
export function setPayerName(db: Db, paymentId: string, name: string, staffId: string | null) {
  const n = db.prepare('update payments set payer_name=? where id=? and member_id is null').run(name.trim(), paymentId).changes;
  if (n) audit(db, staffId, 'payment.payer_name', 'payment', paymentId);
  return n > 0;
}
export function clearReview(db: Db, paymentId: string, staffId: string | null) {
  const n = db.prepare('update payments set review=null where id=? and review is not null').run(paymentId).changes;
  if (n) audit(db, staffId, 'payment.review_clear', 'payment', paymentId);
  return n > 0;
}
/**
 * 잘못 올린 업로드 묶음 되돌리기: 그 묶음으로 들어온 결제와 그 수강권을 지운다(같은 파일을 고친 매핑으로 다시 올릴 수 있게).
 * 출석에 쓰인 수강권의 결제는 남기고 kept 로 센다.
 */
export function revertBatch(db: Db, batchId: string, staffId: string | null) {
  return db.transaction((): { removed: number; kept: number } | { error: 'REFUND_LINKED' | 'HAS_CANCELLED'; count: number } => {
    // 들어온 뒤 취소된 결제(환불 반영, 직접 취소)가 있으면 되돌리지 않는다: 지우고 같은 파일을 다시 올리면 승인으로 되살아난다.
    // 처음부터 취소 행으로 들어온 환불 행은 payment.cancel 기록이 없어 여기에 걸리지 않는다.
    const cancelledAfter = (db.prepare("select count(*) n from payments p where p.import_batch_id=? and p.status='CANCELLED' and exists (select 1 from audit_log a where a.action='payment.cancel' and a.entity_id=p.id)").get(batchId) as { n: number }).n;
    if (cancelledAfter > 0) return { error: 'HAS_CANCELLED', count: cancelledAfter };
    // 이 묶음의 환불 행으로 이미 취소된 원 결제가 있으면 되돌리지 않는다(지운 수강권은 다시 만들 수 없다).
    const linked = (db.prepare("select count(*) n from payments f join payments o on o.id=f.refund_of where f.import_batch_id=? and o.status='CANCELLED'").get(batchId) as { n: number }).n;
    if (linked > 0) return { error: 'REFUND_LINKED', count: linked };
    const rows = db.prepare('select id, pass_id from payments where import_batch_id=?').all(batchId) as { id: string; pass_id: string | null }[];
    let removed = 0, kept = 0;
    for (const p of rows) {
      if (p.pass_id && usedCount(db, p.id, p.pass_id) > 0) { kept++; continue; }
      if (p.pass_id) deletePasses(db, p.id, p.pass_id);
      db.prepare('update payments set refund_of=null where refund_of=?').run(p.id);
      db.prepare("update payments set refund_suggested_of=null, review=case when review='REFUND_SUGGESTED' then 'REFUND_UNMATCHED' else review end where refund_suggested_of=?").run(p.id);
      db.prepare('delete from payments where id=?').run(p.id);
      removed++;
    }
    if (rows.length) audit(db, staffId, 'payment.import_revert', 'import_batch', batchId, { removed, kept });
    return { removed, kept };
  })();
}
/**
 * 묶음 결제("A + B")가 예전처럼 수강권 하나(결제액 전부)로만 만들어진 경우를 고친다. 서버 시작 때 돈다(두 번 돌아도 그대로).
 * 있던 수강권은 남기고(출석·남은 횟수·시작일 그대로) 가격만 정가 비율 몫으로 줄이고, 빠진 상품의 수강권을 같은 시작일로 만든다.
 */
export function repairCombinedPayments(db: Db) {
  return db.transaction(() => {
    const rows = db.prepare("select id, pass_id, member_id, product_name, amount from payments where status='APPROVED' and pass_id is not null and product_name like '%+%'").all() as { id: string; pass_id: string; member_id: string; product_name: string; amount: number }[];
    let fixed = 0;
    for (const p of rows) {
      const plan = splitProducts(db, p.product_name) ? passPlan(db, p.product_name, p.amount) : null;
      if (!plan || plan.length < 2 || paymentPasses(db, p.id, p.pass_id).length > 1) continue;
      const have = db.prepare('select product_id, valid_from from passes where id=?').get(p.pass_id) as { product_id: string; valid_from: string };
      const at = plan.findIndex((x) => x.prod.id === have.product_id);
      if (at < 0) continue;
      db.prepare('update passes set price=? where id=?').run(plan[at].price, p.pass_id);
      const made = plan.flatMap((x, i) => (i === at ? [] : [insertPass(db, p.id, p.member_id, x.prod, have.valid_from, x.price)]));
      audit(db, null, 'payment.split', 'payment', p.id, { kept: p.pass_id, price: plan[at].price, made });
      fixed++;
    }
    return fixed;
  })();
}

/**
 * 예전에 웜업처럼 수업 없는 원데이 상품으로도 수강권(출석 쿠폰)을 만들던 것을 고친다. 서버 시작 때 돈다(두 번 돌아도 그대로).
 * 출석에 안 쓴 그 수강권은 지우고, 결제에 남는 수강권 가격을 정가 비율 몫으로 다시 맞춘다. 출석에 쓴 것은 그대로 두고 센다.
 */
export function repairPasslessPasses(db: Db) {
  return db.transaction(() => {
    const rows = db.prepare(`select ps.id, ps.payment_id, ps.product_id from passes ps join products pr on pr.id=ps.product_id
      where pr.drop_in=1 and ps.payment_id is not null`).all() as { id: string; payment_id: string; product_id: string }[];
    let removed = 0, kept = 0;
    for (const r of rows) {
      if ((db.prepare('select count(*) n from attendances where pass_id=? and cancelled_at is null').get(r.id) as { n: number }).n > 0) { kept++; continue; }
      const p = db.prepare('select id, pass_id, product_name, amount from payments where id=?').get(r.payment_id) as { id: string; pass_id: string | null; product_name: string; amount: number } | undefined;
      db.prepare('delete from attendances where pass_id=?').run(r.id);
      db.prepare('delete from passes where id=?').run(r.id);
      removed++;
      if (!p) continue;
      const rest = (db.prepare('select id, product_id from passes where payment_id=?').all(p.id) as { id: string; product_id: string }[]);
      if (p.pass_id === r.id) db.prepare('update payments set pass_id=? where id=?').run(rest[0]?.id ?? null, p.id);
      const plan = passPlan(db, p.product_name, p.amount) ?? [];
      for (const x of rest) { const hit = plan.find((y) => y.prod.id === x.product_id); if (hit) db.prepare('update passes set price=? where id=?').run(hit.price, x.id); }
      audit(db, null, 'payment.passless', 'payment', p.id, { removedPass: r.id });
    }
    // 웜업 몫을 정가(3만원)로 떼도록 바뀌기 전에 만든 묶음 수강권 값 고치기
    let repriced = 0;
    const combos = db.prepare(`select p.id, p.product_name, p.amount from payments p where p.product_name like '%+%' and exists(select 1 from passes ps where ps.payment_id=p.id)`).all() as { id: string; product_name: string; amount: number }[];
    for (const p of combos) {
      const many = splitProducts(db, p.product_name);
      if (!many?.some(passless)) continue;
      const plan = passPlan(db, p.product_name, p.amount) ?? [];
      for (const x of db.prepare('select id, product_id, price from passes where payment_id=?').all(p.id) as { id: string; product_id: string; price: number }[]) {
        const hit = plan.find((y) => y.prod.id === x.product_id);
        if (!hit || hit.price === x.price) continue;
        db.prepare('update passes set price=? where id=?').run(hit.price, x.id);
        audit(db, null, 'payment.reprice', 'payment', p.id, { pass: x.id, from: x.price, to: hit.price });
        repriced++;
      }
    }
    return { removed, kept, repriced };
  })();
}
