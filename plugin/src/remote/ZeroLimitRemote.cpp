// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
#include "ZeroLimitRemote.h"

#include "../ParameterIDs.h"
#include "../PluginProcessor.h"
#include "Version.h"

#include <algorithm>
#include <array>
#include <iterator>

namespace zl::remote
{
    namespace
    {
        std::vector<std::string> levelFields()
        {
            std::vector<std::string> fields = {
                "inPeakL", "inPeakR", "outPeakL", "outPeakR",
                "inRmsL",  "inRmsR",  "outRmsL",  "outRmsR",
                "inMomentary", "outMomentary", "grDb", "wfCount",
            };
            for (int i = 0; i < kWaveformSlicesPerFrame; ++i)
                fields.push_back("wfPeak" + std::to_string(i));
            for (int i = 0; i < kWaveformSlicesPerFrame; ++i)
                fields.push_back("wfGr" + std::to_string(i));
            return fields;
        }

        constexpr size_t kFixedFields = 12; // wfCount まで

        float toDb(float linear)
        {
            return juce::Decibels::gainToDecibels(linear, -60.0f);
        }
    }

    jmremote::JuceRemoteSession::Product makeProduct(ZeroLimitAudioProcessor& processor)
    {
        jmremote::JuceRemoteSession::Product product;
        product.pluginType = "zerolimit";
        product.pluginName = ZEROLIMIT_PRODUCT_NAME;
        product.pluginVersion = ZEROLIMIT_VERSION_STRING;
        product.exposedParamIds = {
            zl::id::THRESHOLD.getParamID().toStdString(),
            zl::id::OUTPUT_GAIN.getParamID().toStdString(),
            zl::id::LINK.getParamID().toStdString(),
            zl::id::AUTO_RELEASE.getParamID().toStdString(),
            zl::id::RELEASE_MS.getParamID().toStdString(),
            zl::id::MODE.getParamID().toStdString(),
            zl::id::BAND_COUNT.getParamID().toStdString(),
            zl::id::METERING_MODE.getParamID().toStdString(),
            zl::id::DISPLAY_MODE.getParamID().toStdString(),
            zl::id::BYPASS.getParamID().toStdString(),
        };
        product.meterLayout.levelFields = levelFields();
        product.meterLayout.spectrumBins = 0;

        // メーターを送っている間だけ、Editor と同じ共有スナップショットと波形の 2 本目の FIFO を動かす
        product.onMeterSubscription = [&processor](bool streaming)
        {
            if (streaming)
                processor.acquireMeterSnapshot();
            else
                processor.releaseMeterSnapshot();
            processor.setRemoteWaveformEnabled(streaming);
        };

        product.readMeters = [&processor](std::vector<float>& levels)
        {
            if (levels.size() < kFixedFields + 2 * static_cast<size_t>(kWaveformSlicesPerFrame))
                return;
            const auto s = processor.getMeterSnapshot();
            const float grDb = (s.minGainLin >= 1.0f) ? 0.0f : -juce::Decibels::gainToDecibels(s.minGainLin, -60.0f);
            const float fixed[] = {
                toDb(s.inPeakL), toDb(s.inPeakR), toDb(s.outPeakL), toDb(s.outPeakR),
                toDb(s.inRmsL),  toDb(s.inRmsR),  toDb(s.outRmsL),  toDb(s.outRmsR),
                processor.inputMomentary.getMomentaryLKFS(), processor.outputMomentary.getMomentaryLKFS(),
                grDb,
            };
            std::copy(std::begin(fixed), std::end(fixed), levels.begin());

            std::array<float, kWaveformSlicesPerFrame> peaks {};
            std::array<float, kWaveformSlicesPerFrame> grs {};
            const int count = processor.readRemoteWaveform(peaks.data(), grs.data(), kWaveformSlicesPerFrame);
            levels[kFixedFields - 1] = static_cast<float>(count);
            for (int i = 0; i < kWaveformSlicesPerFrame; ++i)
            {
                levels[kFixedFields + static_cast<size_t>(i)] = peaks[static_cast<size_t>(i)];
                levels[kFixedFields + static_cast<size_t>(kWaveformSlicesPerFrame + i)] = grs[static_cast<size_t>(i)];
            }
        };
        return product;
    }
}
