// 상품을 수업 여러 개에 묶기(12-10 해치왕 프로젝트권이 예니초 힙합에서 빠진 건)
import { describe, it, expect, beforeEach } from 'vitest';
import { openDb } from '../src/db.js';
import { seedIfEmpty } from '../src/domain/seed.js';
import { createStaff } from '../src/auth/sessions.js';
import { createApp } from '../src/app.js';
import { makeDb } from './fixtures.js';
import { attend, backfillAttendance } from '../src/domain/attendance.js';
const ORIGIN = 'https://studio.test';
const T = new Date('2026-10-19T10:30:00Z');
const generals = (db: any) => db.prepare("select id from courses where kind='GENERAL' order by id limit 3").all().map((r: any) => r.id) as string[];

describe('pass limited to several courses through its product', () => {
  it('is used only for the chosen courses, ahead of a common pass', () => {
    const { db, member, pass } = makeDb(); const m = member();
    const [a, b, other] = generals(db);
    db.prepare('update products set course_ids=? where id=?').run(JSON.stringify([a, b]), 'p_eight');
    const proj = pass(m, { product: 'p_eight' });
    const common = pass(m, { product: 'p_one' });
    expect(attend(db, { memberId: m, courseId: a, staffId: null, now: T })).toMatchObject({ ok: true, passId: proj });
    expect(attend(db, { memberId: m, courseId: b, staffId: null, now: T })).toMatchObject({ ok: true, passId: proj });
    expect(attend(db, { memberId: m, courseId: other, staffId: null, now: T })).toMatchObject({ ok: true, passId: common });
  });
  it('does not spill into another course when it is the only pass left', () => {
    const { db, member, pass } = makeDb(); const m = member();
    const [a, b, other] = generals(db);
    db.prepare('update products set course_ids=? where id=?').run(JSON.stringify([a, b]), 'p_eight');
    const proj = pass(m, { product: 'p_eight' });
    expect(attend(db, { memberId: m, courseId: other, staffId: null, now: T })).toMatchObject({ ok: false, reason: 'NO_PASS' });
    const wd = (db.prepare('select weekday from courses where id=?').get(other) as any).weekday as number;
    const d = new Date('2026-10-19T00:00:00Z'); while (d.getUTCDay() !== wd) d.setUTCDate(d.getUTCDate() - 1);
    expect(backfillAttendance(db, { memberId: m, passId: proj, courseId: other, date: d.toISOString().slice(0, 10), staffId: null, now: T })).toEqual({ ok: false, reason: 'NOT_FOR_COURSE' });
  });
  it('a course baked into the pass still wins over the product list', () => {
    const { db, member, pass } = makeDb(); const m = member();
    const [a, b] = generals(db);
    db.prepare('update products set course_ids=? where id=?').run(JSON.stringify([a]), 'p_eight');
    pass(m, { product: 'p_eight', courseId: b });
    expect(attend(db, { memberId: m, courseId: a, staffId: null, now: T })).toMatchObject({ ok: false, reason: 'NO_PASS' });
  });
});

describe('PUT /products courseIds', () => {
  let db: any, app: any;
  const req = (path: string, init: any = {}, cookie?: string) => app.request('/api' + path, { ...init, headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) }, body: init.body ? JSON.stringify(init.body) : undefined });
  const login = async () => { const r = await req('/auth/login', { method: 'POST', body: { loginId: 'owner', password: 'pw-12345678' } }); return (r.headers.get('set-cookie') ?? '').split(';')[0]; };
  beforeEach(async () => {
    db = openDb(':memory:'); seedIfEmpty(db);
    await createStaff(db, { loginId: 'owner', name: '원장', role: 'OWNER', password: 'pw-12345678' });
    app = createApp({ db, secureCookies: false, allowedOrigin: ORIGIN, now: () => T });
  });
  it('stores two courses, folds one into courseId, clears on any, blocks deleting a listed course', async () => {
    const o = await login(); const [a, b] = generals(db);
    expect(await (await req('/products/p_eight', { method: 'PUT', body: { courseId: null, courseIds: [a, b] } }, o)).json()).toMatchObject({ courseIds: [a, b] });
    expect(await (await req(`/courses/${b}`, { method: 'DELETE' }, o)).json()).toMatchObject({ error: 'PRODUCTS' });
    const one = await (await req('/products/p_eight', { method: 'PUT', body: { courseId: null, courseIds: [a] } }, o)).json();
    expect(one.courseId).toBe(a); expect(one.courseIds).toBeUndefined();
    const any = await (await req('/products/p_eight', { method: 'PUT', body: { courseId: null, courseIds: null } }, o)).json();
    expect(any.courseId).toBeUndefined(); expect(any.courseIds).toBeUndefined();
    expect((await req('/products/p_eight', { method: 'PUT', body: { courseId: null, courseIds: ['nope'] } }, o)).status).toBe(400);
  });
});
