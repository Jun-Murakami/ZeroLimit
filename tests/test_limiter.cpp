// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
// リミッターの約束: 天井を絶対に超えない。かかっていないときは音を変えない。
#include "TestKit.h"
#include "ParameterIDs.h"

#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers_floating_point.hpp>

#include <cmath>

using namespace testkit;
using Catch::Matchers::WithinAbs;

namespace
{
constexpr double kRate = 48000.0;

struct Settings
{
    float thresholdDb = 0.0f, outputDb = 0.0f;
    bool multi = false;
    int bands = 0; // 0=3 / 1=4 / 2=5 バンド
    bool autoRelease = true;
    float releaseMs = 1.0f;
};

std::unique_ptr<juce::AudioProcessor> makeLimiter(const Settings& s)
{
    auto p = makeProcessor();
    setParameter(*p, zl::id::THRESHOLD.getParamID(), s.thresholdDb);
    setParameter(*p, zl::id::OUTPUT_GAIN.getParamID(), s.outputDb);
    setParameter(*p, zl::id::MODE.getParamID(), s.multi ? 1.0f : 0.0f);
    setParameter(*p, zl::id::BAND_COUNT.getParamID(), static_cast<float>(s.bands));
    setParameter(*p, zl::id::AUTO_RELEASE.getParamID(), s.autoRelease ? 1.0f : 0.0f);
    setParameter(*p, zl::id::RELEASE_MS.getParamID(), s.releaseMs);
    return p;
}

// 急な立ち上がり、低音、ノイズが混ざった、天井を大きく超える信号
Buffer hotSignal(double sampleRate)
{
    const int n = static_cast<int>(sampleRate);
    auto signal = noise(6.0, n, 2, 42);
    const auto bass = sine(sampleRate, 55.0, 9.0, n);
    for (int ch = 0; ch < 2; ++ch)
    {
        signal.addFrom(ch, 0, bass, ch, 0, n);
        for (int i = n / 4; i < n / 2; ++i)
            signal.setSample(ch, i, signal.getSample(ch, i) * 0.01f);
        for (int i = n / 2; i < n; i += 997)
            signal.setSample(ch, i, ch == 0 ? 8.0f : -8.0f);
    }
    return signal;
}
} // namespace

TEST_CASE("The output never goes over the ceiling", "[limiter]")
{
    for (const double sampleRate : { 44100.0, 96000.0 })
    {
        const auto input = hotSignal(sampleRate);
        for (const float threshold : { 0.0f, -6.0f, -30.0f })
            for (const float output : { 0.0f, -1.0f })
                for (int mode = 0; mode < 5; ++mode) // 0-1: Single（自動 / 手動リリース）、2-4: Multi 3/4/5 バンド
                {
                    INFO(sampleRate << " Hz, threshold " << threshold << ", output " << output << ", mode " << mode);
                    const auto processor = makeLimiter({ threshold, output, mode >= 2, mode - 2 < 0 ? 0 : mode - 2, mode != 1 });
                    const auto result = prepareAndRender(*processor, input, sampleRate);
                    // 0 dBFS ちょうどは DAW がクリップと表示するので、それより下でなければならない
                    CHECK(result.getMagnitude(0, result.getNumSamples()) < 1.0f);
                    CHECK(peakDb(result) <= output + 1.0e-4);
                    CHECK(peakDb(result) > output - 1.0);
                }
    }
}

TEST_CASE("Single: a signal under the threshold passes untouched", "[limiter]")
{
    const auto processor = makeLimiter({});
    const auto input = noise(-1.0, 48000);
    CHECK(identical(prepareAndRender(*processor, input, kRate), input));
}

TEST_CASE("Multi: the bands sum back to a flat response", "[limiter]")
{
    for (const double sampleRate : { 44100.0, 48000.0, 96000.0 })
        for (int bands = 0; bands < 3; ++bands)
        {
            const auto processor = makeLimiter({ 0.0f, 0.0f, true, bands });
            auto input = silence(static_cast<int>(sampleRate));
            input.setSample(0, 0, 0.5f);
            input.setSample(1, 0, 0.5f);
            const auto response = prepareAndRender(*processor, input, sampleRate);
            for (const double hz : { 30.0, 80.0, 120.0, 150.0, 250.0, 1000.0, 3000.0, 5000.0, 10000.0, 15000.0, 19000.0 })
            {
                INFO(sampleRate << " Hz, " << bands + 3 << " bands, " << hz << " Hz");
                CHECK_THAT(responseDb(response, 0, sampleRate, hz), WithinAbs(-6.0206, 0.1));
            }
        }
}

TEST_CASE("Lowering the threshold raises quiet signals by the same amount", "[limiter]")
{
    for (const bool multi : { false, true })
    {
        const auto processor = makeLimiter({ -12.0f, 0.0f, multi });
        const auto output = prepareAndRender(*processor, sine(kRate, 1000.0, -40.0, 48000), kRate);
        CHECK_THAT(toneDb(output, 0, kRate, 1000.0, 24000, 24000), WithinAbs(-28.0, 0.05));
    }
}

TEST_CASE("Both channels get the same gain", "[limiter]")
{
    const auto processor = makeLimiter({ -6.0f, 0.0f, false });
    auto input = constant(1.0f, 4800);
    for (int i = 0; i < input.getNumSamples(); ++i)
        input.setSample(1, i, 0.1f);
    const auto output = prepareAndRender(*processor, input, kRate);
    CHECK_THAT(output.getSample(1, 4799) / output.getSample(0, 4799), WithinAbs(0.1, 1.0e-5));
}

TEST_CASE("Manual release: the gain comes back in the set time", "[limiter]")
{
    const auto processor = makeLimiter({ 0.0f, 0.0f, false, 0, false, 100.0f });
    // 天井の 2 倍のピークが 1 つ、そのあとは小さい音
    auto input = constant(0.1f, 48000);
    input.setSample(0, 100, 2.0f);
    const auto output = prepareAndRender(*processor, input, kRate);
    const auto gainAt = [&](int i) { return output.getSample(0, i) / input.getSample(0, i); };
    CHECK_THAT(gainAt(99), WithinAbs(1.0, 1.0e-5));
    CHECK_THAT(gainAt(100), WithinAbs(0.5, 1.0e-4));
    CHECK_THAT(gainAt(100 + 4800), WithinAbs(1.0 - 0.5 * std::exp(-1.0), 1.0e-3));
    CHECK_THAT(gainAt(47999), WithinAbs(1.0, 1.0e-3));
}
