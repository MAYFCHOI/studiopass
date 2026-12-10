import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { persist } from 'zustand/middleware';
import dayjs from 'dayjs';
import type { State, Store, Member, Payment, Pass, Attendance, ScanResult, AssignResult, ImportResult, ImportRow } from '../types';
import { seed } from '../lib/seed';
import { settle } from '../lib/settlement';
import { passFits, activePassesOf } from '../lib/passes';
import { uid, normalizePhone, today, parseQr } from '../lib/util';
import { newRequestKey } from '../lib/useBusy';

const DATA_KEYS: (keyof State)[] = ['studioName', 'members', 'instructors', 'courses', 'products', 'payments', 'passes', 'attendances', 'needsRealPrices'];

/** 데모: 브라우저 저장소 + 가짜 데이터. 로그인 없음, QR 은 AM1. */
export function createDemoStore(): UseBoundStore<StoreApi<Store>> {
  return create<Store>()(
    persist(
      (set, get) => {
        const squash = (x: string) => (x ?? '').replace(/\s+/g, '');
        /** 서버 findProduct 와 같은 규칙: 띄어쓰기 무시, 정확히 같은 이름 → 가장 긴 포함 이름. 쉬는 상품은 제외. */
        const findProduct = (name: string) => {
          const n = squash(name); if (!n) return undefined;
          const live = get().products.filter((x) => x.active !== false);
          return live.find((x) => squash(x.name) === n) ?? live.filter((x) => squash(x.name) && n.includes(squash(x.name))).sort((a, b) => squash(b.name).length - squash(a.name).length)[0];
        };
        const usedOf = (passId?: string) => (passId ? get().attendances.filter((a) => a.passId === passId && !a.cancelledAt).length : 0);
        /** 서버 assignPayment 와 같은 규칙(같은 회원이면 그대로, 다른 회원이면 안 쓴 수강권을 옮김). */
        const assign = (paymentId: string, memberId: string): AssignResult => {
          const s = get();
          const pay = s.payments.find((p) => p.id === paymentId);
          if (!pay) return { ok: true };
          if (pay.status !== 'APPROVED') return { ok: false, error: 'PAYMENT_CANCELLED' };
          if (pay.passId) {
            if (pay.memberId === memberId) return { ok: true, passId: pay.passId };
            const used = usedOf(pay.passId);
            if (used > 0) return { ok: false, error: 'PASS_IN_USE', used };
            set({ payments: s.payments.map((p) => (p.id === paymentId ? { ...p, memberId } : p)), passes: s.passes.map((x) => (x.id === pay.passId ? { ...x, memberId } : x)) });
            return { ok: true, passId: pay.passId, moved: true };
          }
          const prod = findProduct(pay.productName);
          let pass: Pass | undefined;
          if (prod) {
            const from = dayjs(pay.paidAt);
            pass = { id: uid(), memberId, productId: prod.id, courseId: prod.courseId, kind: prod.passKind, totalCount: prod.count, remaining: prod.count, validFrom: from.format('YYYY-MM-DD'), validTo: from.add(prod.periodDays, 'day').format('YYYY-MM-DD'), paymentId: pay.id, price: pay.amount };
          }
          set({
            payments: s.payments.map((p) => (p.id === paymentId ? { ...p, memberId, passId: pass?.id } : p)),
            passes: pass ? [...s.passes, pass] : s.passes,
          });
          return { ok: true, passId: pass?.id };
        };
        const cancelSync = (paymentId: string): { ok: true } | { ok: false; used: number } => {
          const s = get();
          const pay = s.payments.find((p) => p.id === paymentId);
          if (!pay || pay.status === 'CANCELLED') return { ok: true };
          // 서버와 같은 규칙: 출석에 쓰인 수강권의 결제는 취소하지 않는다
          const used = usedOf(pay.passId);
          if (used > 0) return { ok: false, used };
          set({
            payments: s.payments.map((p) => (p.id === paymentId ? { ...p, status: 'CANCELLED', passId: undefined, review: undefined, cancelledLater: true } as Payment : p)), // cancelledLater: 서버의 payment.cancel 기록 대신(되돌리기 판정)
            passes: s.passes.filter((x) => x.id !== pay.passId),
            attendances: s.attendances.filter((a) => !pay.passId || a.passId !== pay.passId),
          });
          return { ok: true };
        };
        const patchPayment = (id: string, patch: Partial<Payment>) => set((s) => ({ payments: s.payments.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
        /** 그 번호를 쓰는 회원이 한 명일 때만 자동 연결(서버와 같은 규칙). */
        const onlyMember = (phone?: string) => { const m = get().members.filter((x) => !x.erased && phone && x.phone === phone); return m.length === 1 ? m[0] : undefined; };
        const attendSync = (memberId: string, courseId: string): ScanResult => {
          const s = get();
          const member = s.members.find((m) => m.id === memberId && !m.erased);
          if (!member) return { ok: false, reason: 'UNKNOWN_MEMBER' };
          const who = { id: member.id, name: member.name };
          const course = s.courses.find((c) => c.id === courseId);
          if (!course) return { ok: false, reason: 'UNKNOWN_COURSE', member: who };
          if (course.active === false) return { ok: false, reason: 'INACTIVE_COURSE', member: who };
          const t = today();
          const dupe = s.attendances.find((a) => !a.cancelledAt && a.memberId === memberId && a.courseId === courseId && dayjs(a.attendedAt).format('YYYY-MM-DD') === t);
          if (dupe) { const p = s.passes.find((x) => x.id === dupe.passId); return { ok: false, reason: 'ALREADY', member: who, remaining: p?.remaining, total: p?.totalCount, validTo: p?.validTo }; }
          const candidates = activePassesOf(s.passes, memberId).filter((p) => passFits(p, course, s.products));
          // 가정: 이 수업 전용 회차권 → 정규 공통 회차권 → 전문반 자유수강권, 같은 순위는 만료 임박 순
          const rank = (p: Pass) => (p.kind === 'PERIOD' ? 2 : p.courseId || s.products.find((x) => x.id === p.productId)?.courseIds?.length ? 0 : 1);
          candidates.sort((a, b) => rank(a) - rank(b) || a.validTo.localeCompare(b.validTo));
          const pass = candidates[0];
          if (!pass) {
            const expired = s.passes.filter((p) => p.memberId === memberId && passFits(p, course, s.products)).sort((a, b) => b.validTo.localeCompare(a.validTo))[0];
            return { ok: false, reason: expired ? (expired.remaining <= 0 ? 'EMPTY' : 'EXPIRED') : course.kind === 'PRO' ? 'PRO_ONLY' : 'NO_PASS', member: who };
          }
          const attendance: Attendance = { id: uid(), memberId, passId: pass.id, courseId, instructorId: course.instructorId, attendedAt: new Date().toISOString() };
          set({
            attendances: [...s.attendances, attendance],
            passes: s.passes.map((p) => (p.id === pass.id ? { ...p, remaining: p.remaining - 1 } : p)),
          });
          return { ok: true, member: who, pass: { ...pass, remaining: pass.remaining - 1 }, course, attendedAt: attendance.attendedAt };
        };
        const importSync = (rows: ImportRow[], batchId: string): ImportResult => {
          const s = get();
          const keyOf = (p: { externalId?: string; payerPhone?: string; paidAt: string; amount?: number }) => p.externalId ? 'x:' + p.externalId : `k:${p.payerPhone}|${p.paidAt}|${p.amount}`;
          const stored = new Map(s.payments.map((p) => [keyOf(p), p]));
          const seen = new Set<string>();
          const ext = new Map<string, number>();
          for (const r of rows) if (r.externalId) ext.set(r.externalId, (ext.get(r.externalId) ?? 0) + 1);
          let added = 0, dup = 0, matched = 0, cancelled = 0, cancelFailed = 0, refundUnmatched = 0, refundSuggested = 0;
          const dupBatches = new Map<string, number>();
          const fresh: Payment[] = [];
          const refundsSame: Payment[] = [];
          const refundsNew: Payment[] = [];
          for (const { raw: _raw, line: _line, ...r0 } of rows) {
            const r = { ...r0, payerPhone: normalizePhone(r0.payerPhone) };
            const k = keyOf(r);
            if (seen.has(k) || stored.has(k)) {
              if (r.status === 'CANCELLED' && r.externalId) { refundsSame.push({ ...r, id: uid(), importBatchId: batchId }); continue; }
              dup++;
              const b = stored.get(k)?.importBatchId;
              if (b && b !== batchId) dupBatches.set(b, (dupBatches.get(b) ?? 0) + 1);
              continue;
            }
            seen.add(k);
            const p: Payment = { ...r, id: uid(), importBatchId: batchId };
            fresh.push(p);
            added++;
            if (p.status === 'CANCELLED' && (!p.externalId || ext.get(p.externalId) === 1)) refundsNew.push(p);
          }
          set({ payments: [...s.payments, ...fresh] });
          for (const p of fresh) {
            if (p.status !== 'APPROVED' || !p.payerPhone) continue;
            const m = onlyMember(p.payerPhone);
            if (m) { assign(p.id, m.id); matched++; }
          }
          // 서버와 같은 규칙: 같은 승인번호의 취소 행은 승인 결제를 취소, 출석에 쓰인 수강권이면 그대로 두고 확인 필요
          for (const x of refundsSame) {
            const pay = get().payments.find((p) => p.externalId === x.externalId && p.status === 'APPROVED');
            if (!pay) { dup++; continue; }
            // 같은 승인번호인데 전화(둘 다 있을 때)나 금액이 다르면 자동 취소하지 않고 제안으로(서버와 같은 규칙, '<번호>#R')
            if ((x.payerPhone && pay.payerPhone && x.payerPhone !== pay.payerPhone) || x.amount !== pay.amount) {
              const ext = x.externalId + '#R';
              if (get().payments.some((p) => p.externalId === ext)) { dup++; continue; }
              set((st) => ({ payments: [...st.payments, { ...x, externalId: ext, status: 'CANCELLED', review: 'REFUND_SUGGESTED', refundSuggestedOf: pay.id }] }));
              added++; refundSuggested++;
              continue;
            }
            if (cancelSync(pay.id).ok) cancelled++; else { patchPayment(pay.id, { review: 'REFUND_IN_USE' }); cancelFailed++; }
          }
          // 승인번호가 다른 환불: 자동 취소하지 않는다. 같은 전화·금액·상품, 30일 안 후보가 하나로 좁혀지면 제안, 아니면 원 결제 고르기
          for (const f of refundsNew) {
            const s2 = get();
            const taken = new Set(s2.payments.map((p) => p.refundOf).filter(Boolean));
            const t = dayjs(f.paidAt);
            const cands = f.payerPhone ? s2.payments.filter((p) => p.status === 'APPROVED' && p.id !== f.id && !taken.has(p.id) && p.payerPhone === f.payerPhone && p.amount === f.amount && p.productName === f.productName && !dayjs(p.paidAt).isAfter(t) && !dayjs(p.paidAt).isBefore(t.subtract(30, 'day'))).sort((a, b) => b.paidAt.localeCompare(a.paidAt)) : [];
            const free = cands.filter((p) => usedOf(p.passId) === 0);
            const pool = free.length ? free : cands;
            const byName = (f.payerName ?? '').trim() ? pool.filter((p) => (p.payerName ?? '').trim() === (f.payerName ?? '').trim()) : [];
            const pick = !pool.length ? undefined : new Set(pool.map((p) => p.memberId ?? '')).size === 1 ? pool[0] : byName.length === 1 ? byName[0] : undefined;
            if (pick) { patchPayment(f.id, { review: 'REFUND_SUGGESTED', refundSuggestedOf: pick.id }); refundSuggested++; }
            else { patchPayment(f.id, { review: 'REFUND_UNMATCHED' }); refundUnmatched++; }
          }
          return { added, dup, matched, cancelled, cancelFailed, refundUnmatched, refundSuggested, rejected: [], rejectedCount: 0, batchId, dupBatches: [...dupBatches].map(([b, n]) => ({ batchId: b, count: n })).sort((a, b) => b.count - a.count) };
        };

        return {
          ...seed(),
          me: { name: '데모', role: 'OWNER' },
          ready: true,
          online: true,
          load: async () => {},
          login: async () => ({ ok: true }),
          logout: async () => {},
          reset: async () => { set(seed()); },
          addMember: async (m) => {
            const s = get();
            const n = s.members.length + 1;
            const member: Member = { ...m, phone: normalizePhone(m.phone), id: 'm_' + uid(), memberNo: `${dayjs().year()}-${String(n).padStart(4, '0')}`, createdAt: new Date().toISOString() };
            set({ members: [...s.members, member] });
            // 등록 시 미배정 결제 중 전화 일치 건 자동 배정(그 번호 회원이 한 명일 때만)
            if (onlyMember(member.phone)) s.payments.filter((p) => !p.memberId && p.status === 'APPROVED' && p.payerPhone && p.payerPhone === member.phone).forEach((p) => assign(p.id, member.id));
            return member;
          },
          updateMember: async (id, patch) => {
            const before = get().members.find((m) => m.id === id)?.phone;
            set((s) => ({ members: s.members.map((m) => (m.id === id ? { ...m, ...patch, phone: patch.phone !== undefined ? normalizePhone(patch.phone) : m.phone } : m)) }));
            const phone = get().members.find((m) => m.id === id)?.phone;
            // 번호를 고치면 그 번호로 기다리던 결제를 연결(서버와 같은 규칙)
            if (phone && phone !== before && onlyMember(phone)?.id === id) get().payments.filter((p) => !p.memberId && !p.passId && p.status === 'APPROVED' && p.payerPhone === phone).forEach((p) => assign(p.id, id));
          },
          eraseMember: async (id) => {
            set((s) => ({
              members: s.members.map((m) => (m.id === id ? { ...m, name: '삭제된 회원', phone: '', memo: undefined, erased: true } : m)),
              payments: s.payments.map((p) => (p.memberId === id ? { ...p, payerName: undefined, payerPhone: '' } : p)),
            }));
          },
          setPayerName: async (paymentId, name) => { patchPayment(paymentId, { payerName: name.trim() }); },
          setPaymentCourse: async (paymentId, courseId) => { patchPayment(paymentId, { courseId: courseId ?? undefined }); },
          // 데모는 결제 칸만 고친다(수강권은 그대로)
          editPayment: async (paymentId, patch) => { patchPayment(paymentId, { ...patch, method: patch.method ?? undefined, courseId: patch.courseId ?? undefined }); return { ok: true }; },
          paymentsTotal: async (month) => get().payments.filter((p) => p.status === 'APPROVED' && dayjs(p.paidAt).format('YYYY-MM') === month).reduce((n, p) => n + (p.amount ?? 0), 0),
          substitutions: async () => [],
          addSubstitution: async () => ({ ok: false, error: 'DEMO' }),
          removeSubstitution: async () => {},
          extraPays: async () => [],
          addExtraPay: async () => {},
          removeExtraPay: async () => {},
          deleteCourse: async (id) => { set((s) => ({ courses: s.courses.map((c) => (c.id === id ? { ...c, active: false, deleted: true } : c)) })); return { ok: true }; },
          saveInstructorDiscount: async (pct) => { set({ instructorDiscountPct: pct }); },
          erasePayer: async (paymentId) => { set((s) => ({ payments: s.payments.map((p) => (p.id === paymentId && !p.memberId ? { ...p, payerName: undefined, payerPhone: '' } : p)) })); },
          issueLink: async (memberId) => location.href.split('#')[0] + '#/members/' + memberId,
          recordMessage: async () => {},
          sendAlimtalkLink: async () => ({ ok: false, error: 'DEMO' }),
          upsertInstructor: async (i) => { set((s) => ({ instructors: s.instructors.some((x) => x.id === i.id) ? s.instructors.map((x) => (x.id === i.id ? i : x)) : [...s.instructors, i] })); },
          upsertCourse: async (c) => { set((s) => ({ courses: s.courses.some((x) => x.id === c.id) ? s.courses.map((x) => (x.id === c.id ? c : x)) : [...s.courses, c] })); },
          upsertProduct: async (p) => { set((s) => ({ products: s.products.some((x) => x.id === p.id) ? s.products.map((x) => (x.id === p.id ? p : x)) : [...s.products, p] })); },
          importPayments: async (rows, opts) => importSync(rows, opts?.batchId ?? newRequestKey()),
          revertImport: async (batchId) => {
            const s = get();
            const later = s.payments.filter((p) => p.importBatchId === batchId && p.status === 'CANCELLED' && (p as Payment & { cancelledLater?: boolean }).cancelledLater).length;
            if (later) return { ok: false, error: 'HAS_CANCELLED', count: later };
            const linked = s.payments.filter((f) => f.importBatchId === batchId && f.refundOf && s.payments.some((o) => o.id === f.refundOf && o.status === 'CANCELLED')).length;
            if (linked) return { ok: false, error: 'REFUND_LINKED', count: linked };
            let removed = 0, kept = 0;
            const drop = new Set<string>(); const dropPasses = new Set<string>();
            for (const p of s.payments.filter((x) => x.importBatchId === batchId)) {
              if (usedOf(p.passId) > 0) { kept++; continue; }
              drop.add(p.id); if (p.passId) dropPasses.add(p.passId); removed++;
            }
            set({
              payments: s.payments.filter((p) => !drop.has(p.id)).map((p) => (p.refundOf && drop.has(p.refundOf) ? { ...p, refundOf: undefined } : p.refundSuggestedOf && drop.has(p.refundSuggestedOf) ? { ...p, refundSuggestedOf: undefined, review: 'REFUND_UNMATCHED' as const } : p)),
              passes: s.passes.filter((x) => !dropPasses.has(x.id)),
              attendances: s.attendances.filter((a) => !dropPasses.has(a.passId)),
            });
            return { ok: true, removed, kept };
          },
          linkRefund: async (refundId, originalId) => {
            const f = get().payments.find((p) => p.id === refundId);
            const o = get().payments.find((p) => p.id === originalId);
            if (!f || f.status !== 'CANCELLED' || (f.review !== 'REFUND_UNMATCHED' && f.review !== 'REFUND_SUGGESTED') || f.refundOf) return { ok: false, error: 'NOT_REFUND', used: 0 };
            if (!o || o.status !== 'APPROVED') return { ok: false, error: 'NOT_APPROVED', used: 0 };
            const r = cancelSync(originalId);
            if (!r.ok) return { ok: false, error: 'PASS_IN_USE', used: r.used };
            patchPayment(refundId, { review: undefined, refundOf: originalId, refundSuggestedOf: undefined });
            return { ok: true };
          },
          clearReview: async (paymentId) => { patchPayment(paymentId, { review: undefined }); },
          extendPass: async (passId, days) => {
            const p = get().passes.find((x) => x.id === passId);
            if (!p) return { ok: false, error: 'NOT_FOUND' };
            if (p.extendedAt) return { ok: false, error: 'ALREADY_EXTENDED' };
            set({ passes: get().passes.map((x) => (x.id === passId ? { ...x, validTo: dayjs(x.validTo).add(days, 'day').format('YYYY-MM-DD'), extendedDays: days, extendedAt: new Date().toISOString() } : x)) });
            return { ok: true };
          },
          undoExtendPass: async (passId) => {
            set({ passes: get().passes.map((x) => (x.id === passId && x.extendedDays ? { ...x, validTo: dayjs(x.validTo).subtract(x.extendedDays, 'day').format('YYYY-MM-DD'), extendedDays: undefined, extendedAt: undefined } : x)) });
          },
          setPassStart: async (passId, from) => {
            const p = get().passes.find((x) => x.id === passId);
            if (!p) return { ok: false, error: 'NOT_FOUND' };
            if (get().attendances.some((a) => a.passId === passId && !a.cancelledAt && (a.attendedOn ?? dayjs(a.attendedAt).format('YYYY-MM-DD')) < from)) return { ok: false, error: 'ATTENDED_BEFORE' };
            const n = dayjs(from).diff(dayjs(p.validFrom), 'day');
            set({ passes: get().passes.map((x) => (x.id === passId ? { ...x, validFrom: from, validTo: dayjs(x.validTo).add(n, 'day').format('YYYY-MM-DD') } : x)) });
            return { ok: true };
          },
          adjustPass: async (passId, remaining) => {
            const p = get().passes.find((x) => x.id === passId);
            if (!p) return { ok: false, error: 'NOT_FOUND' };
            const max = p.remaining + (p.adjustedUsed ?? 0);
            if (remaining > max) return { ok: false, error: 'TOO_MANY' };
            set({ passes: get().passes.map((x) => (x.id === passId ? { ...x, remaining, adjustedUsed: max - remaining || undefined } : x)) });
            return { ok: true };
          },
          backfillAttendance: async ({ memberId, passId, courseId, date }) => {
            const s = get(); const p = s.passes.find((x) => x.id === passId); const c = s.courses.find((x) => x.id === courseId);
            if (!p || !c) return { ok: false, error: 'UNKNOWN_PASS' };
            if (s.attendances.some((a) => !a.cancelledAt && a.memberId === memberId && a.courseId === courseId && dayjs(a.attendedAt).format('YYYY-MM-DD') === date)) return { ok: false, error: 'ALREADY' };
            const fromAdj = (p.adjustedUsed ?? 0) > 0;
            if (!fromAdj && p.remaining <= 0) return { ok: false, error: 'EMPTY' };
            const at: Attendance = { id: uid(), memberId, passId, courseId, instructorId: c.instructorId, attendedAt: dayjs(`${date}T${c.startTime}`).toISOString(), attendedOn: date, backfilled: true };
            set({ attendances: [at, ...s.attendances], passes: s.passes.map((x) => (x.id !== passId ? x : fromAdj ? { ...x, adjustedUsed: (x.adjustedUsed ?? 0) - 1 || undefined } : { ...x, remaining: x.remaining - 1 })) });
            return { ok: true };
          },
          setMemberTier: async (memberId, level) => { set({ members: get().members.map((m) => (m.id === memberId ? { ...m, tierFloor: level ?? undefined } : m)) }); },
          saveTiers: async (tiers) => { set({ tiers: [...tiers].sort((a, b) => a.minCount - b.minCount) }); },
          memberHistory: async (memberId) => {
            const s = get();
            return { attendances: s.attendances.filter((a) => a.memberId === memberId), payments: s.payments.filter((p) => p.memberId === memberId), passes: s.passes.filter((p) => p.memberId === memberId) };
          },
          addPayment: async (p) => {
            const dropIn = !!get().products.find((x) => x.active !== false && x.name === p.productName)?.dropIn;
            const pay: Payment = { id: uid(), source: 'MANUAL', paidAt: p.paidAt ?? new Date().toISOString(), amount: p.amount, payerName: p.payerName, payerPhone: normalizePhone(p.payerPhone), productName: p.productName, status: 'APPROVED', dropIn, method: p.method, courseId: dropIn && !p.memberId ? p.courseId : undefined };
            set((s) => ({ payments: [...s.payments, pay] }));
            if (p.memberId) assign(pay.id, p.memberId);
          },
          assignPayment: async (paymentId, memberId) => assign(paymentId, memberId),
          cancelPayment: async (paymentId) => cancelSync(paymentId),
          unassignPayment: async (paymentId) => {
            const s = get(); const pay = s.payments.find((p) => p.id === paymentId);
            if (!pay?.memberId) return { ok: true };
            const mine = s.passes.filter((x) => x.paymentId === paymentId || x.id === pay.passId).map((x) => x.id);
            const used = s.attendances.filter((a) => mine.includes(a.passId) && !a.cancelledAt).length;
            if (used) return { ok: false, used };
            set({ passes: s.passes.filter((x) => !mine.includes(x.id)), payments: s.payments.map((p) => (p.id === paymentId ? { ...p, memberId: undefined, passId: undefined } : p)) });
            return { ok: true };
          },
          activePasses: (memberId) => activePassesOf(get().passes, memberId),
          attend: async ({ qr, memberId, courseId }) => {
            const id = qr !== undefined ? parseQr(qr) : memberId;
            if (!id) return { ok: false, reason: 'UNKNOWN_QR' };
            return attendSync(id, courseId);
          },
          cancelAttendance: async (id) => {
            const s = get();
            const a = s.attendances.find((x) => x.id === id);
            if (!a || a.cancelledAt) return;
            set({
              attendances: s.attendances.map((x) => (x.id === id ? { ...x, cancelledAt: new Date().toISOString() } : x)),
              passes: s.passes.map((p) => (p.id === a.passId ? { ...p, remaining: p.remaining + 1 } : p)),
            });
          },
          settlement: async (month) => settle(get(), month),
          settlementDetail: async () => null,
        };
      },
      {
        name: 'studiopass-v1',
        version: 4,
        // 데이터만 저장. me/ready/online 은 매번 새로.
        partialize: (s) => Object.fromEntries(DATA_KEYS.map((k) => [k, s[k]])) as Partial<Store>,
      },
    ),
  );
}
