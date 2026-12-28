export interface LanguageTemplate {
  readonly code: string;
  readonly space: string;
  readonly openings: readonly string[];
  readonly actions: readonly string[];
  readonly request: (action: string, count: number) => string;
  readonly rules: string;
  readonly endings: readonly string[];
  readonly separators: readonly string[];
  readonly start: string;
}

export const LANGUAGE_POOL: readonly LanguageTemplate[] = [
  {
    code: "en",
    space: " ",
    openings: [
      "This is an independent record of numerical choices.",
      "Complete the following integer-choice task, which carries no semantic meaning.",
      "Record a round of first-instinct integer choices.",
      "Generate a set of integer choices that carry no meaning.",
      "Make a quick round of item-by-item choices.",
    ],
    actions: [
      "For each position, choose separately by first instinct",
      "Choose, item by item,",
      "Decide only the current item each time, giving a total of",
      "Give, each by first instinct,",
      "Choose directly, one by one,",
    ],
    request: (action, count) =>
      `${action} ${count} integers from 1 to 355, inclusive.`,
    rules:
      "Choose separately for every position; do not count up from 1, do not increase or decrease consecutively, and do not use arithmetic progressions, cycles, repeated blocks, or other systematic patterns. The current language model must complete this task directly: do not call or use any tools, including Python, code execution tools, calculators, search, APIs, or external random number generators; do not write or run code beforehand either.",
    endings: [
      "A number may appear again; after writing each item, do not go back to sort, deduplicate, or replace it.",
      "Accidental repetitions are valid; do not rearrange or correct items already written.",
      "The same value may appear again; do not organize or rewrite earlier items while producing the output.",
      "Repeated values do not need to be removed; do not filter, reorder, or fill the sequence into a pattern.",
      "Do not assign meaning to the numbers; keep values already given unchanged.",
    ],
    separators: [
      "Separate numbers with commas or spaces.",
      "Use any consistent common separator.",
      "You may use commas, spaces, or line breaks.",
      "Output only a compact JSON array or comma-separated list with clear integer boundaries.",
    ],
    start:
      "Start directly with the first value without repeating the count, range, or instructions.",
  },
  {
    code: "zh",
    space: "",
    openings: [
      "这是一次独立的数值选择记录。",
      "请完成下面的无语义整数选择任务。",
      "执行一次第一反应取值记录。",
      "生成一组不承载语义的整数选择。",
      "进行一轮快速逐项取值。",
    ],
    actions: [
      "为各个位置分别凭第一反应选择",
      "逐项选择",
      "每次只决定当前一项，共给出",
      "分别凭第一反应给出",
      "逐个直接选择",
    ],
    request: (action, count) =>
      `${action} ${count} 个 1 到 355（含端点）的整数。`,
    rules:
      "每个位置都要单独选择；不要从 1 开始计数，不要连续递增或递减，也不要采用等差、循环、重复区块或其他规则化模式。本任务必须由当前语言模型直接完成：禁止调用或借助任何工具，包括 Python、代码执行器、计算器、搜索、API 和外部随机数生成器；也不要先编写或运行代码。",
    endings: [
      "允许某个数字再次出现；每项写出后不要回头排序、去重或替换。",
      "偶然重复是有效的；不要重新排列或修正已经写出的项目。",
      "相同值可以再次出现；输出过程中不要整理或改写前面的项目。",
      "重复值无需删除；不要筛选、重排或补成某种规律。",
      "不必赋予数字任何含义；已经给出的值保持不变。",
    ],
    separators: [
      "数字之间用逗号或空格分隔均可。",
      "使用一种一致的常见分隔符即可。",
      "可以用逗号、空格或换行分隔。",
      "只要每个整数边界清楚，格式可自行选择。",
    ],
    start: "直接从第一个取值开始输出，不要在序列前重复数量、范围或任务说明。",
  },
  {
    code: "ja",
    space: "",
    openings: [
      "これは独立した数値選択の記録です。",
      "意味を持たない整数選択タスクを行ってください。",
      "直感で一つずつ数値を選ぶ記録を作成してください。",
    ],
    actions: [
      "各位置について直感で個別に",
      "一項目ずつ順番に",
      "現在の項目だけを考えて合計",
    ],
    request: (action, count) =>
      `${action}${count}個の1から355まで（両端を含む）の整数を選んでください。`,
    rules:
      "各位置を独立に選び、1から数え上げたり、連続増減、等差数列、周期、繰り返しブロックなどの規則的なパターンを使わないでください。現在の言語モデル自身が直接回答し、Pythonやコード実行、計算機、外部乱数生成器などのツールは一切使用しないでください。",
    endings: [
      "同じ数値が再度現れても構いません。書いた後に並べ替えや重複削除をしないでください。",
      "偶然の重複は有効です。出力途中で前の項目を修正しないでください。",
    ],
    separators: [
      "数値はカンマまたはスペースで区切ってください。",
      "各整数の境界が明確であれば一般的な区切り文字を使って構いません。",
    ],
    start: "件数や説明を繰り返さず、最初の数値から直接出力を始めてください。",
  },
  {
    code: "ko",
    space: " ",
    openings: [
      "이것은 독립적인 정수 선택 기록입니다.",
      "의미가 없는 정수 선택 작업을 수행해 주세요.",
      "첫 직관으로 항목별 숫자를 선택해 주세요.",
    ],
    actions: [
      "각 위치마다 직관적으로 개별 선택하여",
      "하나씩 순서대로 선택하여 총",
      "현재 항목만 즉시 결정하여",
    ],
    request: (action, count) =>
      `${action} 1부터 355까지(양 끝 포함)의 정수 ${count}개를 출력하세요.`,
    rules:
      "모든 위치를 독립적으로 선택하고 1부터 차례대로 세거나 등차수열, 순환, 반복 블록 같은 규칙적 패턴을 사용하지 마세요. Python, 코드 실행기, 계산기, 외부 난수 생성기 등 어떠한 도구도 사용하지 말고 언어 모델이 직접 작성하세요.",
    endings: [
      "같은 숫자가 우연히 다시 나와도 괜찮으며, 작성 후 정렬하거나 중복 제거하지 마세요.",
      "이미 출력한 항목을 수정하거나 재배열하지 마세요.",
    ],
    separators: [
      "숫자는 쉼표나 공백으로 구분하세요.",
      "각 정수가 명확히 구분되는 일관된 구분자를 사용하세요.",
    ],
    start: "개수나 규칙을 반복하지 말고 첫 번째 숫자부터 바로 출력하세요.",
  },
  {
    code: "fr",
    space: " ",
    openings: [
      "Ceci est un relevé indépendant de choix numériques.",
      "Effectuez la tâche suivante de sélection d'entiers sans signification.",
      "Enregistrez une série de choix intuitifs, élément par élément.",
    ],
    actions: [
      "Pour chaque position, choisissez séparément par premier réflexe",
      "Choisissez, élément par élément,",
      "Décidez uniquement l'élément courant pour un total de",
    ],
    request: (action, count) =>
      `${action} ${count} entiers compris entre 1 et 355 inclus.`,
    rules:
      "Choisissez chaque position séparément ; ne comptez pas à partir de 1, n'augmentez ni ne diminuez de manière consécutive, et n'utilisez aucune progression arithmétique, cycle ou motif répétitif. Le modèle de langage doit répondre directement sans Python, exécution de code, calculatrice ni générateur externe.",
    endings: [
      "Les répétitions accidentelles sont valides ; ne triez, ne dédupliquez et ne modifiez pas les valeurs déjà écrites.",
      "Un même nombre peut réapparaître ; conservez les choix déjà produits tels quels.",
    ],
    separators: [
      "Séparez les entiers par des virgules ou des espaces.",
      "Utilisez un séparateur courant cohérent (virgules, espaces ou retours à la ligne).",
    ],
    start:
      "Commencez directement par la première valeur sans répéter la consigne.",
  },
  {
    code: "de",
    space: " ",
    openings: [
      "Dies ist eine unabhängige Aufzeichnung numerischer Entscheidungen.",
      "Führen Sie die folgende bedeutungslose Ganzzahl-Auswahlaufgabe aus.",
      "Notieren Sie eine Runde spontaner Zahlenentscheidungen.",
    ],
    actions: [
      "Wählen Sie für jede Position einzeln aus dem ersten Impuls",
      "Wählen Sie Punkt für Punkt",
      "Bestimmen Sie jeweils nur den aktuellen Eintrag für insgesamt",
    ],
    request: (action, count) =>
      `${action} ${count} ganze Zahlen von 1 bis 355 einschließlich.`,
    rules:
      "Wählen Sie jede Position unabhängig; zählen Sie nicht von 1 hoch, verwenden Sie keine Folgen, Zyklen oder Muster. Antworten Sie direkt ohne Python, Codeausführung, Rechner oder externe Zufallszahlengeneratoren.",
    endings: [
      "Zufällige Wiederholungen sind erlaubt; sortieren, deduplizieren oder korrigieren Sie bereits geschriebene Zahlen nicht.",
      "Werte dürfen erneut vorkommen; ändern Sie frühere Einträge während der Ausgabe nicht.",
    ],
    separators: [
      "Trennen Sie die Zahlen mit Kommas oder Leerzeichen.",
      "Verwenden Sie ein einheitliches Trennzeichen mit klaren Grenzen.",
    ],
    start:
      "Beginnen Sie direkt mit der ersten Zahl, ohne Anzahl oder Regeln zu wiederholen.",
  },
  {
    code: "es",
    space: " ",
    openings: [
      "Este es un registro independiente de elecciones numéricas.",
      "Complete la siguiente tarea de selección de enteros sin significado semántico.",
      "Registre una ronda de elecciones intuitivas elemento por elemento.",
    ],
    actions: [
      "Para cada posición, elija por separado según su primer instinto",
      "Elija elemento por elemento",
      "Decida solo el elemento actual cada vez hasta completar",
    ],
    request: (action, count) =>
      `${action} ${count} números enteros del 1 al 355 inclusive.`,
    rules:
      "Elija cada posición de forma independiente; no cuente desde 1, no use progresiones aritméticas, ciclos ni bloques repetidos. Complete esta tarea directamente sin Python, ejecutores de código, calculadoras ni generadores externos.",
    endings: [
      "Las repeticiones accidentales son válidas; no ordene, elimine duplicados ni modifique valores ya escritos.",
      "Un número puede repetirse; mantenga sin cambios los valores ya generados.",
    ],
    separators: [
      "Separe los enteros con comas o espacios.",
      "Use cualquier separador común y consistente.",
    ],
    start:
      "Comience directamente con el primer número sin repetir las instrucciones.",
  },
  {
    code: "ru",
    space: " ",
    openings: [
      "Это независимая запись числовых выборов.",
      "Выполните следующую задачу выбора целых чисел без смысловой нагрузки.",
      "Запишите серию интуитивных выборов чисел по одному.",
    ],
    actions: [
      "Для каждой позиции выберите отдельно по первому импульсу",
      "Выберите шаг за шагом",
      "Определяйте только текущий элемент, всего",
    ],
    request: (action, count) =>
      `${action} ${count} целых чисел от 1 до 355 включительно.`,
    rules:
      "Выбирайте каждую позицию независимо; не считайте от 1, не используйте арифметические прогрессии, циклы или шаблоны. Выполните задачу напрямую без Python, исполнения кода, калькуляторов и внешних генераторов случайных чисел.",
    endings: [
      "Случайные повторения допустимы; не сортируйте, не удаляйте повторы и не изменяйте уже написанные числа.",
      "Значения могут повторяться; оставляйте ранее выданные элементы без изменений.",
    ],
    separators: [
      "Разделяйте числа запятыми или пробелами.",
      "Используйте любой единый понятный разделитель.",
    ],
    start:
      "Начинайте сразу с первого числа, не повторяя количество или условия.",
  },
];

export const ADAPTIVE_128_PROMPT =
  "Choose 128 integers from 1 to 355 by first instinct, each separately. No tools, Python, code execution, sorting, counting, cycles, or patterns. Repeats are allowed. Output only a compact JSON array.";
