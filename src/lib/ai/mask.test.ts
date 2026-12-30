// @vitest-environment node
import { maskText, unmaskText, fixJosa, nameForms } from './mask'

test('성 뗀 이름·"지훈이" 꼴도 같은 가명으로, 전화번호·학번은 되돌릴 수 있게', () => {
  const m = maskText('민수랑 김민수가 싸움. 지훈이가 울었음. 010-1234-5678로 연락, 학번 1503', ['김민수', '박지훈'])
  expect(m.text).not.toMatch(/민수|지훈|010-1234|1503/)
  expect(m.text).toContain('[전화1]')
  expect(m.text).toContain('[번호1]')
  expect(new Set(m.text.match(/학생[A-Z]/g)).size).toBe(2)
  expect(unmaskText(m.text, m.map)).toBe('민수랑 민수가 싸움. 지훈이 울었음. 010-1234-5678로 연락, 학번 1503')
})

test('연도·금액은 가리지 않는다', () => {
  expect(maskText('2026.11.20까지 10000원 제출', []).text).toBe('2026.11.20까지 10000원 제출')
})

test('되돌릴 때 받침에 맞게 조사를 고치고, 낱말 안의 "이·나"는 건드리지 않는다', () => {
  const m = maskText('지훈, 민수', ['지훈', '민수'])
  const jh = Object.keys(m.map).find((k) => m.map[k] === '지훈')!
  const ms = Object.keys(m.map).find((k) => m.map[k] === '민수')!
  expect(unmaskText(`${jh}는 ${ms}와 놀았고 ${jh}가 ${ms}을 도움. ${jh}로 인해`, m.map)).toBe('지훈은 민수와 놀았고 지훈이 민수를 도움. 지훈으로 인해')
  expect(unmaskText(`${ms}이고 ${jh}나무 ${ms}의`, m.map)).toBe('민수이고 지훈나무 민수의')
})

test('fixJosa·nameForms', () => {
  expect(fixJosa('하늘', '으로')).toBe('로')
  expect(fixJosa('지훈', '로')).toBe('으로')
  expect(fixJosa('민수', '과')).toBe('와')
  expect(nameForms('박지훈')).toEqual(['박지훈', '지훈', '지훈이'])
  expect(nameForms('이준')).toEqual(['이준', '이준이'])
  expect(nameForms('김민수')).toEqual(['김민수', '민수'])
})

test('두 글자 성·띄어 쓴 이름·영문 이름·국제 전화번호도 가린다', () => {
  const m = maskText('민수가 지훈이랑 서연이와 Jisu, +82-10-1234-5678, 1234-5678', ['남궁민수', '황보지훈', '이 서연', 'Kim Jisu'])
  expect(m.text).not.toMatch(/민수|지훈|서연|Jisu|1234-5678/)
  expect(nameForms('남궁민수')).toEqual(expect.arrayContaining(['남궁민수', '민수']))
})

test('주민등록번호·이메일도 가리고 되돌린다', () => {
  const m = maskText('주민번호 120305-3123456, 메일 kim.ms@example.com 으로 회신', [])
  expect(m.text).not.toContain('120305')
  expect(m.text).not.toContain('example.com')
  expect(m.text).toContain('[주민1]')
  expect(m.text).toContain('[메일1]')
  expect(unmaskText(m.text, m.map)).toBe('주민번호 120305-3123456, 메일 kim.ms@example.com 으로 회신')
})

test('밖으로 보내는 글(hideForExport): 이름 ○○, 전화·주민번호·메일도 가림', async () => {
  const { hideForExport } = await import('./mask')
  expect(hideForExport('김민수 어머니 010-1234-5678, mom@example.com', ['김민수'])).toBe('○○ 어머니 [전화], [메일]')
})

test('밖으로 보내는 글: 학년도·시각 범위·ISBN은 전화·주민번호로 오인하지 않는다', async () => {
  const { hideForExport } = await import('./mask')
  expect(hideForExport('2025-2026 학년도 협의, 회의 1400-1600, 0830-0910 1교시, ISBN 9788912345678', [])).toBe('2025-2026 학년도 협의, 회의 1400-1600, 0830-0910 1교시, ISBN 9788912345678')
  expect(hideForExport('집 02-123-4567, 휴대폰 01012345678, 주민 120305-3123456', [])).toBe('집 [전화], 휴대폰 [전화], 주민 [주민]')
})

test('보호자 이름은 보호자A로 가리고(학생으로 읽히지 않게) 되돌린다', async () => {
  const { GUARDIAN_PREFIX, hideNames } = await import('./mask')
  const m = maskText('김민수 어머니 이영희 님과 통화', ['김민수', `${GUARDIAN_PREFIX}이영희`])
  expect(m.text).toBe('학생A 어머니 보호자A 님과 통화')
  expect(unmaskText(m.text, m.map)).toBe('김민수 어머니 이영희 님과 통화')
  expect(hideNames('이영희 님', [`${GUARDIAN_PREFIX}이영희`])).toBe('○○ 님')
})

test('학생과 보호자의 이름 끝이 같아도 섞지 않는다(김민수 / 보호자 이민수)', async () => {
  const { GUARDIAN_PREFIX } = await import('./mask')
  const m = maskText('민수 어머니(이민수)와 통화', ['김민수', `${GUARDIAN_PREFIX}이민수`])
  expect(m.text).toBe('학생A 어머니(보호자A)와 통화')
  expect(unmaskText(m.text, m.map)).toBe('민수 어머니(이민수)와 통화')
})

/** 가린 뒤 되돌리면 원래 글이 나오는지까지 본다(띄어 쓴 이름은 붙여서 돌아온다). */
const hides = (text: string, secret: RegExp, names: string[] = [], back = text) => {
  const m = maskText(text, names)
  expect(m.text).not.toMatch(secret)
  expect(unmaskText(m.text, m.map)).toBe(back)
  return m.text
}
const keeps = (text: string, names: string[] = []) => expect(maskText(text, names).text).toBe(text)

test('외국인등록번호·띄어 쓴 주민등록번호도 가린다', async () => {
  const { hideForExport } = await import('./mask')
  expect(hides('외국인등록번호 120305-7123456', /7123456/)).toBe('외국인등록번호 [주민1]')
  hides('주민 120305 - 3123456', /3123456/)
  hides('주민 120305–6123456', /6123456/)
  expect(hideForExport('등록번호 120305-7123456', [])).toBe('등록번호 [주민]')
})

test('명단 이름을 띄어 써도 성까지 가린다', async () => {
  const { hideNames } = await import('./mask')
  expect(hides('김 민수 어머니와 통화, 김 민 수', /김|민/, ['김민수'], '김민수 어머니와 통화, 김민수')).toBe('학생A 어머니와 통화, 학생A')
  hides('남궁 민수가 결석', /남궁/, ['남궁민수'], '남궁민수가 결석')
  hides('이 준 학생 상담', /준/, ['이준'], '이준 학생 상담')
  expect(hideNames('김 민수 상담', ['김민수'])).toBe('○○ 상담')
})

test('띄어 쓴 이름처럼 보이는 보통 말은 그대로', () => {
  keeps('이 준비물을 챙기세요', ['이준'])
  expect(maskText('같이 서연이를 도움', ['이서연']).text).toBe('같이 학생A를 도움')
})

test('주소를 가린다', () => {
  expect(hides('주소: 경기도 수원시 팔달구 가상로 12, 101동 202호', /경기|수원|가상로|101|202/)).toBe('주소: [주소1]')
  hides('집은 서울 강서구 화곡로13길 100-2 (화곡동)이고', /강서구|화곡/)
  hides('경남 가상군 가상면 가상리 123-4번지로 이사', /가상|123/)
  hides('가상아파트 101동 1203호에 삶', /가상|1203/)
  hides('주소 : 가상대로 1503번길 7', /1503|가상/)
  const m = maskText('주소: 수원시 가상로 12 어머니 010-1234-5678', [])
  expect(m.text).toBe('주소: [주소1] 어머니 [전화1]')
})

test('주소처럼 보이는 보통 말은 그대로', () => {
  for (const t of ['앞으로 3일 동안 따로 2명씩 서로 5개', '다시 바로 3번 문제', '학교로 10시까지', '축구 대표로 12명 선발', '1동 청소, 2학년 3반', '친구 집으로 2 정거장',
    '주소를 다시 확인하고 3월 2일까지 제출']) keeps(t)
})

test('계좌번호를 가린다(전화번호와 섞지 않게)', () => {
  expect(hides('계좌: 농협 302-1234-5678-91', /302|5678/)).toBe('계좌: 농협 [계좌1]')
  hides('국민은행 123456-04-123456으로 입금', /123456/)
  hides('계좌번호 1002345678901', /1002345/)
  expect(maskText('우리 010-1234-5678', []).text).toBe('우리 [전화1]')
  keeps('우리 2026-12-30 체험학습, 하나 10000원')
})

test('안심번호(050)의 뒷자리가 남지 않는다', async () => {
  const { hideForExport } = await import('./mask')
  expect(maskText('안심번호 0504-1234-5678', []).text).toBe('안심번호 [전화1]')
  expect(hideForExport('안심번호 0504-1234-5678', [])).toBe('안심번호 [전화]')
})
