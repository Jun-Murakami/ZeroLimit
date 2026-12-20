// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
import React, { useLayoutEffect, useRef } from 'react';
import { Box, Typography } from '@mui/material';
import { MIN_DB, LOUDNESS_MIN_LKFS } from '../utils/format';
import { holdText, meterValues, subscribeMeterFrames, type HoldKind, type MeterReader } from '../store/meterStore';
import { blitImage, canvasDpr, crisp, prepareCanvas, renderStaticLayer } from './meterCanvas';

// メーター描画定数
//  レンジは Threshold/Output フェーダー・GR メーターと揃えて 0..-30 dB。
//  中点(-15)に設定して VISUAL_EXPONENT=1 の線形マッピングになる（GR と視覚的に揃う）。
const METER_HEIGHT = 160;
const DEFAULT_BAR_WIDTH = 24;
const TARGET_DB_AT_MID = -15;
const LINEAR_AT_TARGET = (TARGET_DB_AT_MID - MIN_DB) / (0 - MIN_DB);
const VISUAL_EXPONENT = Math.log(0.5) / Math.log(Math.max(1e-6, LINEAR_AT_TARGET));

const dbToUnit = (db: number): number => {
  const clamped = Math.max(MIN_DB, Math.min(0, db));
  const linear = (clamped - MIN_DB) / (0 - MIN_DB);
  return Math.pow(linear, VISUAL_EXPONENT);
};
const dbToY = (db: number, h: number): number => h - dbToUnit(db) * h;

// ============================
// 描画ループ（React を通さない）
// ============================
//  メーター値は React の state にしない（store/meterStore.ts）。各バーは meterStore のフレーム通知で
//  自分のキャンバスへ直接描き、値が前回と同じなら描かない。キャンバスのサイズはサイズ（解像度）が
//  変わったときだけ設定し直し、グラデーションはサイズごとに 1 回だけ作る。

/**
 * バー 1 本の描画ループ。すぐ 1 回描き、以降は meterStore のフレーム通知ごとに描く。
 *  value() が前回描いた値と同じで解像度も変わっていなければ描かない。戻り値で購読解除。
 */
function startBarLoop(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
  value: () => number,
  paint: (ctx: CanvasRenderingContext2D, dpr: number, v: number) => void,
): () => void {
  let drawnValue = Number.NaN;
  let drawnDpr = 0;
  const frame = () => {
    const v = value();
    const dpr = canvasDpr();
    if (v === drawnValue && dpr === drawnDpr) return;
    const ctx = prepareCanvas(canvas, cssW, cssH, dpr);
    if (!ctx) return;
    paint(ctx, dpr, v);
    drawnValue = v;
    drawnDpr = dpr;
  };
  frame();
  return subscribeMeterFrames(frame);
}

// レベル / ラウドネスメーター共通のバーのグラデーション（下=シアン → 黄 → 上=赤）
const createLevelGradient = (ctx: CanvasRenderingContext2D, cssH: number): CanvasGradient => {
  const grad = ctx.createLinearGradient(0, cssH, 0, 0);
  grad.addColorStop(0, '#4fc3f7');
  grad.addColorStop(0.6, '#4fc3f7');
  grad.addColorStop(0.8, '#ffeb3b');
  grad.addColorStop(1, '#ff5252');
  return grad;
};

// ============================
// レベルメーター（dB, 上=0dBFS）
// ============================
//  read: meterStore の現在値からこのバーの値を取り出す（store/meterStore.ts の readInL など。参照を安定させる）。
export const LevelMeterBar: React.FC<{ read: MeterReader; label: string; width?: number; height?: number }> = ({
  read,
  label,
  width,
  height,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cssW = width ?? DEFAULT_BAR_WIDTH;
  const cssH = height ?? METER_HEIGHT;

  // 外部ストア（meterStore）の購読。サイズが変わったら描き直して張り直す。
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let grad: CanvasGradient | null = null;
    const level = () => Math.max(MIN_DB, Math.min(0, read(meterValues)));
    return startBarLoop(canvas, cssW, cssH, level, (ctx, dpr, clamped) => {
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.fillStyle = '#333';
      ctx.fillRect(0, 0, cssW, cssH);

      if (!grad) grad = createLevelGradient(ctx, cssH);
      const yTop = dbToY(clamped, cssH);
      ctx.fillStyle = grad;
      ctx.fillRect(0, yTop, cssW, cssH - yTop);

      // GR メーターと同じ目盛り値（0 と最下端を省いた中間値）を、
      //  左側のみ短い線で引く。
      ctx.strokeStyle = '#666';
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      [-3, -6, -9, -12, -18, -24].forEach((db) => {
        const ya = crisp(dbToY(db, cssH), dpr);
        ctx.moveTo(0, ya);
        ctx.lineTo(cssW * 0.25, ya);
      });
      ctx.stroke();
    });
  }, [read, cssW, cssH]);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      <Box sx={{ height: 36, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', pb: 0.25 }}>
        <Typography variant='caption' sx={{ fontSize: '9px', color: 'text.secondary', fontWeight: 500, lineHeight: 1 }}>
          {label}
        </Typography>
      </Box>
      <canvas
        ref={canvasRef}
        style={{ borderRadius: 2, border: '1px solid #333', width: cssW, height: cssH }}
      />
    </Box>
  );
};

// ============================
// GR メーター（上=0dB、下方向にリダクション量）
// ============================
//  Threshold/Output フェーダーのスケールに合わせて 0..-30 dB 範囲で描画。
const GR_MAX_DB = 30; // 表示上限（フェーダー側と揃える）
const grToUnit = (grDb: number): number => Math.max(0, Math.min(1, grDb / GR_MAX_DB));

// GR メーターの目盛り（バーの上に重ねる）。動かないので画像に一度だけ描いて毎フレーム重ねる。
const drawGrMarks = (ctx: CanvasRenderingContext2D, cssW: number, cssH: number, dpr: number, compact: boolean) => {
  // compact: ラベルを省いて左端から短いティックだけ（波形モードの細いバー用）。
  // 通常: 数値の両脇に水平線を引く ("—— -24 ——")。Threshold/Output フェーダーの目盛りと揃える。
  // 0 と -30 は省略（端点は描かない）。
  if (compact) {
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 0.5;
    [3, 6, 9, 12, 18, 24].forEach((db) => {
      const y = grToUnit(db) * cssH;
      const ya = crisp(y, dpr);
      ctx.beginPath();
      ctx.moveTo(0, ya);
      ctx.lineTo(cssW * 0.35, ya);
      ctx.stroke();
    });
    return;
  }
  ctx.font = '9px sans-serif';
  const tickColor = 'rgba(255,255,255,0.28)';
  ctx.fillStyle = tickColor;
  ctx.strokeStyle = tickColor;
  ctx.lineWidth = 1;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const centerX = cssW / 2;
  [3, 6, 9, 12, 18, 24].forEach((db) => {
    const y = grToUnit(db) * cssH;
    const labelText = `-${db}`;
    const textWidth = Math.ceil(ctx.measureText(labelText).width);
    const halfGap = textWidth / 2 + 3; // 文字幅 + 両脇 3px の余白

    const ya = crisp(y, dpr);
    // 左セグメント（左端 〜 文字の直前）
    ctx.beginPath();
    ctx.moveTo(0, ya);
    ctx.lineTo(centerX - halfGap, ya);
    ctx.stroke();
    // 右セグメント（文字の直後 〜 右端）
    ctx.beginPath();
    ctx.moveTo(centerX + halfGap, ya);
    ctx.lineTo(cssW, ya);
    ctx.stroke();

    ctx.fillText(labelText, centerX, y);
  });
};

export const GainReductionMeterBar: React.FC<{ read: MeterReader; width?: number; height?: number; compact?: boolean }> = ({
  read,
  width,
  height,
  compact = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cssW = width ?? DEFAULT_BAR_WIDTH * 2;
  const cssH = height ?? METER_HEIGHT;

  // 外部ストア（meterStore）の購読。サイズが変わったら描き直して張り直す。
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let grad: CanvasGradient | null = null;
    let marks: HTMLCanvasElement | null = null;
    let marksDpr = 0;
    const unit = () => grToUnit(read(meterValues));
    return startBarLoop(canvas, cssW, cssH, unit, (ctx, dpr, u) => {
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.fillStyle = '#333';
      ctx.fillRect(0, 0, cssW, cssH);

      const barHeight = u * cssH;
      // 圧縮量が深くなるほど（バーが下に伸びるほど）赤に近づく向きで、上から下まで一直線にリニア遷移。
      // 深い圧縮まで届かない軽い動作時でも色の差分が見えるよう中間の停滞帯は設けない。
      if (!grad) {
        grad = ctx.createLinearGradient(0, 0, 0, cssH);
        grad.addColorStop(0, '#ffab00');
        grad.addColorStop(1, '#ff5252');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, cssW, barHeight);

      if (!marks || marksDpr !== dpr) {
        marks = renderStaticLayer(canvas.width, canvas.height, dpr, (m) => drawGrMarks(m, cssW, cssH, dpr, compact));
        marksDpr = dpr;
      }
      blitImage(ctx, marks, dpr);
    });
  }, [read, cssW, cssH, compact]);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      <Box sx={{ height: 36, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', pb: 0.25 }}>
        <Typography variant='caption' sx={{ fontSize: '9px', color: 'text.secondary', fontWeight: 500, lineHeight: 1 }}>
          GR
        </Typography>
      </Box>
      <canvas
        ref={canvasRef}
        style={{ borderRadius: 2, border: '1px solid #333', width: cssW, height: cssH }}
      />
    </Box>
  );
};


// ============================
// ラウドネス（Momentary LKFS）メーター
// ============================
//  単一バーで -60..0 LKFS を非線形スケール（dbToUnit と同じ視覚カーブ）
//  LOUDNESS_MIN_LKFS は utils/format からインポート（formatLkfs と共有）。

const lkfsToUnit = (lkfs: number): number => {
  const clamped = Math.max(LOUDNESS_MIN_LKFS, Math.min(0, lkfs));
  const linear = (clamped - LOUDNESS_MIN_LKFS) / (0 - LOUDNESS_MIN_LKFS);
  return Math.pow(linear, VISUAL_EXPONENT);
};
const lkfsToY = (lkfs: number, h: number): number => h - lkfsToUnit(lkfs) * h;

export const LoudnessMeterBar: React.FC<{ read: MeterReader; width?: number; height?: number; label?: string }> = ({
  read,
  width,
  height,
  label,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cssW = width ?? DEFAULT_BAR_WIDTH * 2 + 4;
  const cssH = height ?? METER_HEIGHT;

  // 外部ストア（meterStore）の購読。サイズが変わったら描き直して張り直す。
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let grad: CanvasGradient | null = null;
    const lkfs = () => Math.max(LOUDNESS_MIN_LKFS, Math.min(0, read(meterValues)));
    return startBarLoop(canvas, cssW, cssH, lkfs, (ctx, dpr, clamped) => {
      ctx.clearRect(0, 0, cssW, cssH);
      ctx.fillStyle = '#333';
      ctx.fillRect(0, 0, cssW, cssH);

      if (!grad) grad = createLevelGradient(ctx, cssH);
      const yTop = lkfsToY(clamped, cssH);
      ctx.fillStyle = grad;
      ctx.fillRect(0, yTop, cssW, cssH - yTop);

      ctx.strokeStyle = '#666';
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      [0, -6, -12, -18, -24, -30, -40, -50, -60].forEach((lk) => {
        const ya = crisp(lkfsToY(lk, cssH), dpr);
        ctx.moveTo(0, ya);
        ctx.lineTo(cssW * 0.15, ya);
      });
      ctx.stroke();
    });
  }, [read, cssW, cssH]);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      {/* Momentary モードは 1 段ラベル。下端に寄せてメーターにくっつける。 */}
      <Box sx={{ height: 36, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', pb: 0.25 }}>
        <Typography variant='caption' sx={{ fontSize: '9px', color: 'text.secondary', fontWeight: 500, lineHeight: 1 }}>
          {label ?? 'LKFS'}
        </Typography>
      </Box>
      <canvas
        ref={canvasRef}
        style={{ borderRadius: 2, border: '1px solid #333', width: cssW, height: cssH }}
      />
    </Box>
  );
};

// ============================
// ピークホールドの数値表示
// ============================
//  React の state にせず、meterStore のフレーム通知で表示テキストが変わったときだけ textContent を
//  書き換える（ホールドが伸びている間も周りの列は再レンダしない）。Typography には children を渡さない
//  ので、React がこのテキストを書き戻すことはない。
export const MeterHoldText: React.FC<{ kind: HoldKind; width: number; fontSize: string }> = ({ kind, width, fontSize }) => {
  const textRef = useRef<HTMLSpanElement>(null);

  // 外部ストア（meterStore）の購読。mount 時はペイント前に今のホールドを書いておく。
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    let shown: string | null = null;
    const show = () => {
      const text = holdText(kind);
      if (text === shown) return;
      shown = text;
      el.textContent = text;
    };
    show();
    return subscribeMeterFrames(show);
  }, [kind]);

  return <Typography ref={textRef} variant='caption' sx={{ fontSize, width, textAlign: 'center', lineHeight: 1 }} />;
};

// dB / LKFS 表示フォーマットは utils/format.ts に分離（react-refresh 対応）。
