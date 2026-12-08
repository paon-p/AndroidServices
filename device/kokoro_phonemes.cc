#include <cstdint>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#include "sherpa-onnx/c-api/cxx-api.h"

int main(int argc, char **argv) {
    if (argc != 7) {
        std::cerr << "Usage: kokoro-phonemes MODEL PHONEMES WAV SPEAKER SPEED PAUSE\n";
        return 2;
    }

    try {
        using namespace sherpa_onnx::cxx;
        const std::filesystem::path model_directory(argv[1]);
        OfflineTtsConfig config;
        config.model.kokoro.model = (model_directory / "model.int8.onnx").string();
        config.model.kokoro.voices = (model_directory / "voices.bin").string();
        config.model.kokoro.tokens = (model_directory / "tokens.txt").string();
        config.model.num_threads = 2;
        config.silence_scale = std::stof(argv[6]);

        GenerationConfig generation;
        generation.sid = std::stoi(argv[4]);
        generation.speed = std::stof(argv[5]);
        generation.silence_scale = config.silence_scale;
        std::ifstream input(argv[2]);
        for (std::string line; std::getline(input, line);) {
            std::istringstream values(line);
            std::vector<int32_t> sentence{
                std::istream_iterator<int32_t>(values), std::istream_iterator<int32_t>()};
            if (!sentence.empty()) {
                generation.phoneme_codepoints.push_back(std::move(sentence));
            }
        }
        if (generation.phoneme_codepoints.empty()) {
            std::cerr << "Missing Kokoro phonemes\n";
            return 2;
        }

        const auto tts = OfflineTts::Create(config);
        auto audio = tts.Generate("", generation);
        Wave wave;
        wave.sample_rate = audio.sample_rate;
        wave.samples = std::move(audio.samples);
        return wave.samples.empty() || !WriteWave(argv[3], wave) ? 1 : 0;
    } catch (const std::exception &) {
        std::cerr << "Kokoro synthesis failed\n";
        return 1;
    }
}
