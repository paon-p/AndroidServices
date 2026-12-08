#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

#include <rapidocrlite/rapidocrlite.h>

#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_JPEG
#define STBI_ONLY_PNG
#define STBI_NO_STDIO
#include <stb_image.h>

namespace {

constexpr int compressed_side = 960;
constexpr int tile_side = 1600;
constexpr int tile_padding = 160;

struct Bounds {
    int left;
    int top;
    int right;
    int bottom;
};

struct Line {
    int left;
    int right;
    int center_y;
    int height;
    float quality;
    std::string text;
};

int tile_count(int length) {
    constexpr int stride = tile_side - 2 * tile_padding;
    return length <= tile_side ? 1 : (length + stride - 1) / stride;
}

bool recognize(rpocr_ocr* engine, const rpocr_image& image, std::vector<Line>& lines, bool split) {
    const int columns = split ? tile_count(image.width) : 1;
    const int rows = split ? tile_count(image.height) : 1;
    std::vector<uint8_t> crop;
    for (int row = 0; row < rows; ++row) {
        for (int column = 0; column < columns; ++column) {
            const Bounds core{image.width * column / columns, image.height * row / rows,
                image.width * (column + 1) / columns, image.height * (row + 1) / rows};
            const Bounds tile{std::max(0, core.left - tile_padding), std::max(0, core.top - tile_padding),
                std::min(image.width, core.right + tile_padding), std::min(image.height, core.bottom + tile_padding)};
            const int width = tile.right - tile.left;
            const int height = tile.bottom - tile.top;
            const auto* rgb = image.rgb + (tile.top * image.width + tile.left) * 3;
            if (width != image.width) {
                crop.resize(width * height * 3);
                for (int offset = 0; offset < height; ++offset) {
                    std::memcpy(crop.data() + offset * width * 3, rgb + offset * image.width * 3, width * 3);
                }
                rgb = crop.data();
            }
            const rpocr_image region{width, height, rgb};
            rpocr_result result{};
            if (rpocr_recognize(engine, &region, &result) != RPOCR_OK) return false;
            for (size_t index = 0; index < result.count; ++index) {
                const auto& item = result.items[index];
                if (!item.text || item.confidence < 0.5f) continue;
                const int left = tile.left + item.bbox_x;
                const int right = left + item.bbox_w;
                const int top = tile.top + item.bbox_y;
                const bool clipped = (tile.left > 0 && left <= tile.left + 2) ||
                    (tile.right < image.width && right >= tile.right - 2) ||
                    (tile.top > 0 && top <= tile.top + 2) ||
                    (tile.bottom < image.height && top + item.bbox_h >= tile.bottom - 2);
                lines.push_back({left, right, top + item.bbox_h / 2, item.bbox_h,
                    item.confidence - (clipped ? 1.0f : 0.0f), item.text});
            }
            rpocr_result_free(&result);
        }
    }
    return true;
}

void print_lines(std::vector<Line>& lines, bool split) {
    std::stable_sort(lines.begin(), lines.end(), [](const Line& first, const Line& second) {
        return first.center_y < second.center_y;
    });
    for (auto start = lines.begin(); start != lines.end();) {
        const auto end = std::find_if(start + 1, lines.end(), [start](const Line& next) {
            return next.center_y - start->center_y > std::max(2, std::min(start->height, next.height) / 2);
        });
        std::stable_sort(start, end, [](const Line& first, const Line& second) { return first.left < second.left; });
        for (auto line = start; line != end;) {
            auto best = line++;
            while (split && line != end) {
                const int overlap = std::min(best->right, line->right) - std::max(best->left, line->left);
                if (2 * overlap < std::max(best->right - best->left, line->right - line->left)) break;
                if (line->quality > best->quality) best = line;
                ++line;
            }
            std::cout << best->text << '\n';
        }
        start = end;
    }
}

}

int main(int argc, char** argv) {
    if (argc != 4) return 1;

    constexpr int max_bytes = 5 * 1024 * 1024;
    constexpr int64_t max_pixels = 32 * 1024 * 1024;
    constexpr int max_dimension = 16 * 1024;
    std::vector<stbi_uc> encoded(max_bytes + 1);
    const auto length = std::fread(encoded.data(), 1, encoded.size(), stdin);
    int width = 0;
    int height = 0;
    if (length == 0 || length > max_bytes ||
        !stbi_info_from_memory(encoded.data(), static_cast<int>(length), &width, &height, nullptr) ||
        std::max(width, height) > max_dimension ||
        static_cast<int64_t>(width) * height > max_pixels) {
        return 2;
    }
    std::unique_ptr<stbi_uc, decltype(&stbi_image_free)> pixels(
        stbi_load_from_memory(encoded.data(), static_cast<int>(length), &width, &height, nullptr, STBI_rgb),
        stbi_image_free);
    if (!pixels) return 2;

    rpocr_options options;
    rpocr_options_init(&options);
    options.det_use_dilation = 1;
    options.use_cls = 0;
    std::unique_ptr<rpocr_ocr, decltype(&rpocr_destroy)> engine(
        rpocr_create(argv[1], argv[2], argv[3], &options), rpocr_destroy);
    if (!engine) return 1;
    const int longest = std::max(width, height);
    const bool split = longest > 2400 || (longest > tile_side && longest > 3 * std::min(width, height));
    const rpocr_image original{width, height, pixels.get()};
    std::vector<Line> lines;
    if (!split && longest > compressed_side) {
        const int resized_width = std::max(1, width * compressed_side / longest);
        const int resized_height = std::max(1, height * compressed_side / longest);
        std::vector<uint8_t> resized(resized_width * resized_height * 3);
        if (rpocr_resize_linear_rgb(pixels.get(), width, height, resized.data(), resized_width, resized_height) != RPOCR_OK ||
            !recognize(engine.get(), {resized_width, resized_height, resized.data()}, lines, false)) return 1;
    }
    if (lines.empty() && !recognize(engine.get(), original, lines, split)) return 1;
    print_lines(lines, split);
}
