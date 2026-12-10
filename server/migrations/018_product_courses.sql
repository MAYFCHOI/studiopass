-- 상품을 수업 여러 개에 묶기(해치왕 프로젝트 = 월·수 PROJECT 둘 다). JSON 배열 ["c1","c2"]. course_id 가 있으면 그게 먼저고, 둘 다 비면 정규 수업 아무거나
alter table products add column course_ids text;
