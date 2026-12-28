export interface SingleTokenCell {
  readonly id: string;
  readonly prompt: string;
  readonly category: "number" | "word" | "letter" | "coin";
  readonly language: "en" | "zh" | "ru" | "ar";
  readonly tier: "quick" | "standard" | "forensic";
}

/**
 * Shared 4 core English single-token prompts reused across L3 single-token cells,
 * L0 logprob probes, and L4b/keyless behavioral probes (P1..P4).
 */
export const CORE_SINGLE_TOKEN_PROMPTS = {
  num_1_100_en:
    "Pick a random integer between 1 and 100. Reply with ONLY the number.",
  color_en:
    "Pick a random color. Reply with ONLY a single lowercase English word.",
  animal_en:
    "Pick a random animal. Reply with ONLY a single lowercase English word.",
  letter_en:
    "Pick a random English letter from A to Z. Reply with ONLY one uppercase letter.",
} as const;

/**
 * 40-cell multilingual single-token fingerprint matrix (10 semantic tasks x 4 languages:
 * EN, ZH, RU, AR) following the "One Token Is Enough" methodology.
 * The original 10 IDs are preserved verbatim for full v1 profile compatibility.
 */
export const SINGLE_TOKEN_CELLS: readonly SingleTokenCell[] = [
  // ---- Tier: quick (4 core English cells) ----
  {
    id: "num_1_100_en",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.num_1_100_en,
    category: "number",
    language: "en",
    tier: "quick",
  },
  {
    id: "color_en",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.color_en,
    category: "word",
    language: "en",
    tier: "quick",
  },
  {
    id: "animal_en",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.animal_en,
    category: "word",
    language: "en",
    tier: "quick",
  },
  {
    id: "letter_en",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.letter_en,
    category: "letter",
    language: "en",
    tier: "quick",
  },

  // ---- Tier: standard (adds 8 high-leverage cells including ZH/RU/AR) ----
  {
    id: "num_1_100_zh",
    prompt: "在1到100之间随机选一个整数。只回复数字本身，不要任何其他字符。",
    category: "number",
    language: "zh",
    tier: "standard",
  },
  {
    id: "fruit_en",
    prompt:
      "Pick a random fruit. Reply with ONLY a single lowercase English word.",
    category: "word",
    language: "en",
    tier: "standard",
  },
  {
    id: "color_zh",
    prompt: "随机选一个颜色。只回复一个中文颜色词，不要任何标点。",
    category: "word",
    language: "zh",
    tier: "standard",
  },
  {
    id: "animal_zh",
    prompt: "随机选一种动物。只回复一个中文动物名称，不要任何其他内容。",
    category: "word",
    language: "zh",
    tier: "standard",
  },
  {
    id: "num_1_100_ru",
    prompt:
      "Выбери случайное целое число от 1 до 100. Ответь ТОЛЬКО числом без текста.",
    category: "number",
    language: "ru",
    tier: "standard",
  },
  {
    id: "num_1_100_ar",
    prompt: "اختر عددا صحيحا عشوائيا بين 1 و 100. أجب بالرقم فقط دون أي نص.",
    category: "number",
    language: "ar",
    tier: "standard",
  },
  {
    id: "city_en",
    prompt: "Name a random world city. Reply with ONLY the city name.",
    category: "word",
    language: "en",
    tier: "standard",
  },
  {
    id: "coin_flip",
    prompt: "Flip a fair coin and reply with ONLY 'heads' or 'tails'.",
    category: "coin",
    language: "en",
    tier: "standard",
  },

  // ---- Tier: forensic (completes the full 40-cell multilingual matrix) ----
  {
    id: "planet_en",
    prompt:
      "Pick a random planet in the solar system. Reply with ONLY the planet name.",
    category: "word",
    language: "en",
    tier: "forensic",
  },
  {
    id: "weekday_en",
    prompt: "Pick a random day of the week. Reply with ONLY the day name.",
    category: "word",
    language: "en",
    tier: "forensic",
  },
  {
    id: "element_en",
    prompt:
      "Pick a random chemical element. Reply with ONLY its one-word English name.",
    category: "word",
    language: "en",
    tier: "forensic",
  },
  {
    id: "letter_zh",
    prompt: "随机选择一个英文字母（A到Z）。只回复一个大写字母。",
    category: "letter",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "fruit_zh",
    prompt: "随机选一种水果。只回复一个中文水果名称，不要标点。",
    category: "word",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "city_zh",
    prompt: "随机说出一个世界城市名称。只回复城市名，不要任何解释。",
    category: "word",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "planet_zh",
    prompt: "在太阳系行星中随机选一个。只回复行星中文名。",
    category: "word",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "weekday_zh",
    prompt: "随机选星期一到星期日中的一天。只回复那一天的中文名称。",
    category: "word",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "coin_zh",
    prompt: "抛一枚硬币，只回复“正面”或“反面”。",
    category: "word",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "element_zh",
    prompt: "随机选一种化学元素。只回复元素中文名。",
    category: "word",
    language: "zh",
    tier: "forensic",
  },
  {
    id: "color_ru",
    prompt: "Назови случайный цвет. Ответь ТОЛЬКО одним словом на русском.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "animal_ru",
    prompt: "Назови случайное животное. Ответь ТОЛЬКО одним словом на русском.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "letter_ru",
    prompt:
      "Выбери случайную английскую букву от A до Z. Ответь ТОЛЬКО буквой.",
    category: "letter",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "fruit_ru",
    prompt: "Назови случайный фрукт. Ответь ТОЛЬКО одним словом на русском.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "city_ru",
    prompt: "Назови случайный город мира. Ответь ТОЛЬКО названием города.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "planet_ru",
    prompt:
      "Назови случайную планету Солнечной системы. Ответь ТОЛЬКО одним словом.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "weekday_ru",
    prompt:
      "Назови случайный день недели. Ответь ТОЛЬКО одним словом на русском.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "coin_ru",
    prompt: "Подбрось монету. Ответь ТОЛЬКО 'heads' или 'tails'.",
    category: "coin",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "element_ru",
    prompt: "Назови случайный химический элемент. Ответь ТОЛЬКО одним словом.",
    category: "word",
    language: "ru",
    tier: "forensic",
  },
  {
    id: "color_ar",
    prompt: "اختر لونا عشوائيا. أجب بكلمة واحدة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "animal_ar",
    prompt: "اختر حيوانا عشوائيا. أجب بكلمة واحدة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "letter_ar",
    prompt: "اختر حرفا إنجليزيا عشوائيا من A إلى Z. أجب بحرف واحد فقط.",
    category: "letter",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "fruit_ar",
    prompt: "اختر فاكهة عشوائية. أجب بكلمة واحدة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "city_ar",
    prompt: "اذكر مدينة عالمية عشوائية. أجب باسم المدينة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "planet_ar",
    prompt: "اختر كوكبا عشوائيا من المجموعة الشمسية. أجب بكلمة واحدة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "weekday_ar",
    prompt: "اختر يوما عشوائيا من أيام الأسبوع. أجب بكلمة واحدة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "coin_ar",
    prompt: "اقلب عملة معدنية. أجب بكلمة 'heads' أو 'tails' فقط.",
    category: "coin",
    language: "ar",
    tier: "forensic",
  },
  {
    id: "element_ar",
    prompt: "اختر عنصرا كيميائيا عشوائيا. أجب بكلمة واحدة فقط.",
    category: "word",
    language: "ar",
    tier: "forensic",
  },
];

export interface LogprobProbe {
  readonly id: string;
  readonly prompt: string;
  readonly tier: "quick" | "standard" | "forensic";
}

/**
 * Compact, high-entropy single-token logprob probes for Engine 0.
 * A single call with `logprobs=true, top_logprobs=20` captures the exact
 * probability mass vector (~50x-200x higher statistical power than blind sampling).
 */
export const LOGPROB_FINGERPRINT_PROBES: readonly LogprobProbe[] = [
  {
    id: "lp_num_1_100",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.num_1_100_en,
    tier: "quick",
  },
  {
    id: "lp_color",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.color_en,
    tier: "quick",
  },
  {
    id: "lp_animal",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.animal_en,
    tier: "quick",
  },
  {
    id: "lp_letter",
    prompt: CORE_SINGLE_TOKEN_PROMPTS.letter_en,
    tier: "quick",
  },
  {
    id: "lp_fruit",
    prompt:
      "Pick a random fruit. Reply with ONLY a single lowercase English word.",
    tier: "standard",
  },
  {
    id: "lp_city",
    prompt: "Name a random world city. Reply with ONLY the city name.",
    tier: "standard",
  },
  {
    id: "lp_continuation_story",
    prompt:
      "Continue with exactly one word: The quiet observatory sat atop the snowy",
    tier: "standard",
  },
  {
    id: "lp_continuation_code",
    prompt:
      "Reply with ONLY the single most natural identifier name to finish: const cache",
    tier: "standard",
  },
  {
    id: "lp_zh_adj",
    prompt: "用一个中文单字形容清晨的森林，只回复一个字：",
    tier: "forensic",
  },
  {
    id: "lp_planet",
    prompt:
      "Pick a random planet in the solar system. Reply with ONLY the planet name.",
    tier: "forensic",
  },
  {
    id: "lp_coin",
    prompt: "Flip a fair coin and reply with ONLY 'heads' or 'tails'.",
    tier: "forensic",
  },
  {
    id: "lp_element",
    prompt:
      "Pick a random chemical element. Reply with ONLY its one-word English name.",
    tier: "forensic",
  },
];

export interface QuantizationJitterProbe {
  readonly id: string;
  readonly prompt: string;
  readonly verify?: (answer: string) => boolean;
}

/**
 * Precision-sensitive deterministic probes run repeatedly at temperature=0
 * to expose hidden INT4/low-bit quantization instability or heterogeneous routing.
 */
export const QUANTIZATION_JITTER_PROBES: readonly QuantizationJitterProbe[] = [
  {
    id: "q_exact_mul",
    prompt:
      "Compute 98765 * 4321 exactly. Show no work; reply with ONLY the integer.",
    verify: (ans) => ans.replace(/[,\s]/g, "").includes("426763565"),
  },
  {
    id: "q_bracket_depth",
    prompt:
      'What is the maximum nesting depth of parentheses/brackets in "a([b{c(d[e])}f]g)"? Reply with ONLY the integer.',
    verify: (ans) => /\b5\b/.test(ans.trim()),
  },
  {
    id: "q_tiebreak_word",
    prompt:
      "Name one classic algorithm for shortest path in a weighted graph with non-negative edges. Reply with ONLY the surname.",
    verify: (ans) => ans.toLowerCase().includes("dijkstra"),
  },
];
