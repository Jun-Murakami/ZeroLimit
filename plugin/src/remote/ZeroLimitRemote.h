// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
#pragma once

// スマホリモート（JmRemote）の製品結線層。ZEROLIMIT_ENABLE_REMOTE のときだけビルドする。
//  接続・自動 ON・状態保存・トラック名・メーター送信の仕組みは JmRemote の JuceRemoteSession が持ち、
//  ここは「ZeroLimit がスマホに何を見せるか」だけを決める（JmRemote docs/04 の 3 層構造）。

#include <JuceRemoteSession.h>

class ZeroLimitAudioProcessor;

namespace zl::remote
{
    /// 1 フレームで送る波形 slice の最大数。スマホは 30Hz で受け、slice は約 200Hz なので 1 フレーム
    ///  平均 7 個弱。タイマーの揺れで 2 フレーム分たまっても送り切れるよう余裕を持たせる。
    constexpr int kWaveformSlicesPerFrame = 12;

    // pluginType "zerolimit":
    //  - パラメータ: THRESHOLD / OUTPUT_GAIN / LINK / AUTO_RELEASE / RELEASE_MS / MODE / BAND_COUNT /
    //    METERING_MODE / DISPLAY_MODE / BYPASS
    //  - メーター（Editor と同じ共有スナップショット）:
    //      inPeakL, inPeakR, outPeakL, outPeakR, inRmsL, inRmsR, outRmsL, outRmsR（dBFS、下限 -60）
    //      inMomentary, outMomentary（LKFS）、grDb（0 以上の dB）
    //    波形（Editor の waveformUpdate と同じ約 200Hz の slice）:
    //      wfCount（このフレームの slice 数）、wfPeak0..11（リニア振幅）、wfGr0..11（0 以上の dB）
    //  - 状態・固有コマンドはない（ui.identify のみ。JuceRemoteSession が処理する）
    jmremote::JuceRemoteSession::Product makeProduct(ZeroLimitAudioProcessor& processor);
}
