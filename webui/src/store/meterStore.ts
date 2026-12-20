// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
//
// メーター値の外部ストア（React の state にしない）。
//  App の meterUpdate 購読から ingestMeterUpdate() で現在値とピークホールドを書き込み、
//  rAF 1 回にまとめて購読者（subscribeMeterFrames）へ通知する。購読者は
//   - メーターのバー（VUMeter.tsx）: 自分のキャンバスへ直接描く（値が変わらなければ描かない）
//   - ピークホールド表示（MeterHoldText）: 表示テキストが変わったときだけ textContent を書き換える
//  以前はこれらを App の state に持っていたため、meterUpdate ごとに App 全体
//  （フェーダー・Release セクションを含む）が再レンダしていた。

import type { MeterUpdateData } from '../types';
import { LOUDNESS_MIN_LKFS, MIN_DB, formatDb, formatLkfs } from '../utils/format';

/** バーが描く現在値（IN/OUT は dB、GR は dB（>= 0）、LKFS は Momentary）。 */
export interface MeterValues {
  inL: number;
  inR: number;
  outL: number;
  outR: number;
  grDb: number;
  inLkfs: number;
  outLkfs: number;
}

const values: MeterValues = {
  inL: MIN_DB,
  inR: MIN_DB,
  outL: MIN_DB,
  outR: MIN_DB,
  grDb: 0,
  inLkfs: LOUDNESS_MIN_LKFS,
  outLkfs: LOUDNESS_MIN_LKFS,
};

/** 現在値（読み取り専用）。バーは MeterReader でここから自分の値を取り出す。 */
export const meterValues: Readonly<MeterValues> = values;

// ピークホールド（数値表示用、クリックでリセット）
const holds = {
  inL: MIN_DB,
  inR: MIN_DB,
  outL: MIN_DB,
  outR: MIN_DB,
  gr: 0,
  inLkfs: LOUDNESS_MIN_LKFS,
  outLkfs: LOUDNESS_MIN_LKFS,
};

const clampDb = (db: number) => Math.max(MIN_DB, Math.min(0, db));
const clampLkfs = (v: number) => Math.max(LOUDNESS_MIN_LKFS, Math.min(0, v));

// ============================
// フレーム通知（rAF 1 本）
// ============================
type FrameListener = () => void;
const listeners = new Set<FrameListener>();
let rafId: number | null = null;

const flush = () => {
  rafId = null;
  listeners.forEach((listener) => listener());
};

/** 次の animation frame で購読者へ通知する（同じフレーム内の複数回の更新は 1 回にまとまる）。 */
const requestFrame = () => {
  if (rafId === null && listeners.size > 0) rafId = requestAnimationFrame(flush);
};

/** 値（またはホールド）が更新されたフレームごとに listener を呼ぶ。戻り値で購読解除。 */
export function subscribeMeterFrames(listener: FrameListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
}

// ============================
// 書き込み（App の meterUpdate 購読から）
// ============================

/** meterUpdate 1 件を取り込む。mode はこのフレームの meteringMode（0=Peak / 1=RMS / 2=Momentary）。 */
export function ingestMeterUpdate(m: MeterUpdateData, mode: number): void {
  if (mode === 2) {
    const iL = m.input?.momentary ?? LOUDNESS_MIN_LKFS;
    const oL = m.output?.momentary ?? LOUDNESS_MIN_LKFS;
    values.inLkfs = iL;
    values.outLkfs = oL;
    if (iL > holds.inLkfs) holds.inLkfs = clampLkfs(iL);
    if (oL > holds.outLkfs) holds.outLkfs = clampLkfs(oL);
  } else {
    const isRms = mode === 1;
    const iL = (isRms ? m.input?.rmsLeft  : m.input?.truePeakLeft)  ?? MIN_DB;
    const iR = (isRms ? m.input?.rmsRight : m.input?.truePeakRight) ?? MIN_DB;
    const oL = (isRms ? m.output?.rmsLeft  : m.output?.truePeakLeft)  ?? MIN_DB;
    const oR = (isRms ? m.output?.rmsRight : m.output?.truePeakRight) ?? MIN_DB;
    values.inL = iL;
    values.inR = iR;
    values.outL = oL;
    values.outR = oR;
    holds.inL = Math.max(holds.inL, clampDb(iL));
    holds.inR = Math.max(holds.inR, clampDb(iR));
    holds.outL = Math.max(holds.outL, clampDb(oL));
    holds.outR = Math.max(holds.outR, clampDb(oR));
  }

  const gr = m.grDb ?? 0;
  values.grDb = gr;
  if (gr > holds.gr) holds.gr = gr;
  requestFrame();
}

/**
 * メーターモード切替時に、新モード側の現在値とホールドを MIN に落とす（ちらつき防止）。
 *  JUCE は選択モードに該当するデータしか送らないため、切替直後の一瞬、UI は新モードで描画する一方で
 *  値は旧モードのままになる。ここで MIN にしておけば、次の meterUpdate でフレッシュな値に
 *  置き換わるまでの 1 フレームは "無音" 表示になって自然。
 */
export function resetMetersForMode(nextIndex: number): void {
  if (nextIndex === 2) {
    values.inLkfs = LOUDNESS_MIN_LKFS;
    values.outLkfs = LOUDNESS_MIN_LKFS;
    holds.inLkfs = LOUDNESS_MIN_LKFS;
    holds.outLkfs = LOUDNESS_MIN_LKFS;
  } else {
    values.inL = MIN_DB;
    values.inR = MIN_DB;
    values.outL = MIN_DB;
    values.outR = MIN_DB;
    holds.inL = MIN_DB;
    holds.inR = MIN_DB;
    holds.outL = MIN_DB;
    holds.outR = MIN_DB;
  }
  requestFrame();
}

export function resetInHold(): void {
  holds.inL = MIN_DB;
  holds.inR = MIN_DB;
  holds.inLkfs = LOUDNESS_MIN_LKFS;
  requestFrame();
}

export function resetOutHold(): void {
  holds.outL = MIN_DB;
  holds.outR = MIN_DB;
  holds.outLkfs = LOUDNESS_MIN_LKFS;
  requestFrame();
}

export function resetGrHold(): void {
  holds.gr = 0;
  requestFrame();
}

// ============================
// 読み出し
// ============================

/** バー 1 本が描く値を現在値から取り出す。コンポーネントに渡すのは下のモジュール定数（参照が安定）。 */
export type MeterReader = (v: Readonly<MeterValues>) => number;
export const readInL: MeterReader = (v) => v.inL;
export const readInR: MeterReader = (v) => v.inR;
export const readOutL: MeterReader = (v) => v.outL;
export const readOutR: MeterReader = (v) => v.outR;
/** Waveform モードの細い OUT（L/R の大きい方を単バーで）。 */
export const readOutMax: MeterReader = (v) => Math.max(v.outL, v.outR);
export const readGr: MeterReader = (v) => v.grDb;
export const readInLkfs: MeterReader = (v) => v.inLkfs;
export const readOutLkfs: MeterReader = (v) => v.outLkfs;

/** ピークホールド表示の種類（outMax は Waveform モードの細い OUT 用）。 */
export type HoldKind = 'inL' | 'inR' | 'outL' | 'outR' | 'outMax' | 'gr' | 'inLkfs' | 'outLkfs';

/** ピークホールドの表示テキスト。 */
export function holdText(kind: HoldKind): string {
  switch (kind) {
    case 'inL':
      return formatDb(holds.inL);
    case 'inR':
      return formatDb(holds.inR);
    case 'outL':
      return formatDb(holds.outL);
    case 'outR':
      return formatDb(holds.outR);
    case 'outMax':
      return formatDb(Math.max(holds.outL, holds.outR));
    case 'gr':
      return `-${holds.gr.toFixed(1)}`;
    case 'inLkfs':
      return formatLkfs(holds.inLkfs);
    case 'outLkfs':
      return formatLkfs(holds.outLkfs);
  }
}
