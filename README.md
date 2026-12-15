# תרגיל בונוס — שימוש בטוח ויצירתי בסוכני תכנות (AI Coding Agents)
**קורס C/C++ לאלגוריתמיקה מעשית (67315), חורף 2026–2027**

---

## 1. מימוש התרגיל — אילו חלקים מומשו?
מימשנו את **כל שלושת חלקי התרגיל כסדרם**, תוך שמירה מלאה על קובצי המקור ב-C מתרגיל 2 (`sort_bus_lines.c`, `sort_bus_lines.h`, `test_bus_lines.c`, `main.c`) ללא כל שינוי בלוגיקה הפנימית שלהם, ועבודה מבוקרת ב-Git (ענף `main` וענף פיתוח `v2-llm`):

* **חלק א' (חובה) — Python Bindings לקוד C באמצעות `ctypes`:**
  * חימום ובדיקת ארכיטקטורה על `fib.c` ← ספרייה משותפת `libfib.dll` ← מודול `fib_module.py` ← בדיקות `pytest` כולל מקרי קצה (`test_fib.py`).
  * הרחבה מלאה על קבצי תרגיל 2 (`sort_bus_lines.c`, `test_bus_lines.c`) ← ספרייה משותפת `libbuslines.dll` ← מודול מעטפת `bus_lines_module.py` (ממפה את `struct BusLine` ו-`enum SortType`, מאמת קלטים ומגן מפני גלישות/ערכים לא תקינים) ← חבילת בדיקות אוטומטית מקיפה (`test_bus_lines.py`).
* **חלק ב' (רשות) — ויזואליזציה של זיכרון ומצביעים:**
  * כלי ויזואליזציה חיצוניים וחינוכיים (שאינם משנים את קוד ה-C המקורי) המדגימים צעד-אחר-צעד את כתובות הזיכרון ואריתמטיקת המצביעים (`start`, `end`, `i`, `j`, `j+1`, `pivot`) הן עבור **Bubble Sort** והן עבור **Quick Sort + Partition**, בשני מימושים משלימים: ב-C (`visualize_sorts.c`) וב-Python (`visualize_bubble_sort.py`), מלווים בבדיקות אוטומטיות (`test_visualizers.py`).
* **חלק ג' (רשות) — הרחבת בונוס מקורית: תוסף Chrome בשם `LangWeave`:**
  * תוסף דפדפן מלא (**Manifest V3**) ללימוד אנגלית פסיבי והדרגתי תוך כדי קריאה שוטפת בעברית, המשלב אלגוריתם בלשני ואימות הקשר באמצעות **Gemini AI**.

---

## 2. הרחבות — מה מימשנו ומה הן כוללות?

### הרחבת חלק ג': **LangWeave** — לימוד אנגלית פסיבי בשיטת Diglot Weave + Gemini AI
תוסף Chrome עצמאי (ללא שרת חיצוני) שהופך כל אתר בעברית (כתבות חדשות, ויקיפדיה, מאמרים ו-WhatsApp Web) לסביבת רכישת שפה הדרגתית:
* **אלגוריתם בלשני מדורג (`engine.js`, `dictionary.js`, `corpus_15k.js`):** משלב מילון אוצר (~300 מילים וביטויים כבולים + הגנות הומוגרפים) עם קורפוס תדירות של ~15,000 מילים המדורגות לפי **CEFR (`A1–C2`)**, ומחשב לכל מילה ציון משוקלל של **בהירות הקשר**, **התאמת רמת CEFR ($i+1$)** ו-**Cache אישי**.
* **4 שלבי קריאה הדרגתיים (`4%` עד `100%` אנגלית):** החל ממילות מפתח בודדות (`4%–18%`), דרך צירופים וסמיכויות (`19%–45%`), פיצול חכם לפסוקיות לוגיות ותרגומן (`46%–85%`), ועד קריאה מלאה באנגלית ביישור `LTR` נקי (`86%–100%`).
* **אימות הקשר חכם וזיהוי שמות (`background.js`, `names.js`):** מזהה שמות פרטיים, שמות משפחה ותארים בעברית כדי למנוע תרגום שגוי של שמות (למשל *"מאיר כהן"* ≠ `illuminating כהן`), ושולח פסקאות במקביל ל-**Gemini Flash / Flash-Lite API** (עם מפתח חינמי של המשתמש) או ל-**Gemini Nano** המקומי בדפדפן לאימות/תיקון הקשר, בליעת צירופים דו-מילתיים (`absorb_word`), וגיבוי תלת-שכבתי אוטומטי בעת עומס רשת.
* **מצב התקדמות אוטומטית מבוסס מחקר (`evaluateAutoProgression`):** מבוסס על סף הכיסוי הלקסיקלי של *Hu & Nation (2000)* (95%+ הבנה ללא לחיצה לעזרה) ורכישה פסיבית של *Pellicer-Sánchez (2016)* (~8 חשיפות למילה).
* **ביצועים, אבטחה וחוויית משתמש:** עיבוד `Time-Sliced` (`<= 6.5ms`) לגלילה חלקה, בידוד כיווניות ב-`<bdi dir="ltr">`, סינון פרסומות (`Taboola`/`Outbrain`), החרגה מוחלטת של שדות קלט, כרטיסיית הגייה קולית (`Web Speech API`), ו-Cache אישי לחיזוק מילים.
* **בדיקות אוטומטיות:** `test_part_c_extension.py` מאמת את תקינות ה-Manifest, התאמת ה-DOM ב-Popup, עושר המילון, וכללי הבטיחות והביצועים.

---

## 3. מבנה הקוד

```text
BonusEx2/
├── sort_bus_lines.c / .h          # קוד C מקורי מתרגיל 2 (Bubble Sort ו-Quick Sort על BusLine) — ללא שינוי
├── test_bus_lines.c / .h          # פונקציות בדיקה מקוריות ב-C מתרגיל 2 — ללא שינוי
├── main.c                         # נקודת הכניסה המקורית ב-C מתרגיל 2
├── fib.c / fib.h                  # פונקציית פיבונאצ'י ב-C (חימום חלק א')
├── fib_module.py / main.py        # Python ctypes wrapper לפיבונאצ'י
├── bus_lines_module.py            # Python ctypes bindings מאובטחים לספריית קווי האוטובוס (חלק א')
├── visualize_sorts.c              # ויזואליזציה של כתובות זיכרון ומצביעים ב-C ל-Bubble ו-Quick Sort (חלק ב')
├── visualize_bubble_sort.py       # ויזואליזציה צעד-אחר-צעד של Bubble Sort ב-Python (חלק ב')
├── test_fib.py                    # בדיקות pytest למודול פיבונאצ'י כולל מקרי קצה
├── test_bus_lines.py              # בדיקות pytest מלאות ל-bus_lines_module (מיון, ולידציה ומקרי קצה)
├── test_visualizers.py            # בדיקות pytest לכלי הויזואליזציה ב-C וב-Python
├── test_part_c_extension.py       # בדיקות pytest לארכיטקטורה, מילון ובטיחות של תוסף הכרום
├── PRIVACY.md                     # הצהרת פרטיות לתוסף LangWeave (מוכן ל-Chrome Web Store)
└── part_c_chrome_extension/       # תוסף ה-Chrome LangWeave (חלק ג', Manifest V3)
    ├── manifest.json              # הגדרות התוסף והרשאות מינימליות
    ├── corpus_15k.js              # קורפוס ~15,000 מילים מדורגות CEFR
    ├── dictionary.js              # מילון אוצר, ביטויים מרובי-מילים וחסימת הומוגרפים
    ├── names.js                   # רשימות שמות פרטיים, שמות משפחה ותארים בעברית
    ├── engine.js                  # מנוע בלשני: ניקוד הקשר, התאמת CEFR, פיצול פסוקיות ו-Auto-Mode
    ├── content.js / content.css   # סריקה אינקרמנטלית ב-DOM, סינון פרסומות, BiDi וכרטיסיית הגייה
    ├── background.js              # Service Worker: אימות הקשר ותרגום עם Gemini API / Gemini Nano
    ├── popup.html / .css / .js    # ממשק הכיול (רמת CEFR, צפיפות 4%–100%, מצב אוטומטי ו-Cache אישי)
    └── demo_page.html             # עמוד הדגמה מקומי לבדיקה מהירה
```

---

## 4. הוראות הפעלה

### א. קימפול ספריות ה-C והרצת חלקים א'–ב'
```bash
# 1. קימפול הספריות המשותפות (Windows / MinGW — ב-Linux/macOS החליפו .dll ב-.so)
gcc -shared -O2 -o libfib.dll fib.c
gcc -shared -O2 -o libbuslines.dll sort_bus_lines.c test_bus_lines.c

# 2. קימפול והרצת כלי הויזואליזציה ב-C (Bubble Sort + Quick Sort)
gcc -O2 -o visualize_sorts visualize_sorts.c sort_bus_lines.c test_bus_lines.c
./visualize_sorts

# 3. הרצת ויזואליזציית Bubble Sort ב-Python
python visualize_bubble_sort.py

# 4. הרצת כל חבילת הבדיקות האוטומטיות (חלקים א', ב' ו-ג')
pytest -q
```

### ב. התקנה והפעלה של תוסף הכרום `LangWeave` (חלק ג')
1. פתחו בדפדפן Chrome (או Edge / Brave) את הכתובת `chrome://extensions`.
2. הפעילו בפינה העליונה את מתג **Developer mode** (מצב פיתוח).
3. לחצו על **Load unpacked** ובחרו את התיקייה `part_c_chrome_extension`.
4. פתחו כל כתבה בעברית (או את הקובץ `part_c_chrome_extension/demo_page.html`), ולחצו על אייקון **LW** בסרגל הכלים:
   * בחרו רמת `CEFR` (`A1–C2`) וצפיפות (`4%–100%`), או הפעילו **התקדמות אוטומטית**.
   * **לאימות הקשר מלא ולתרגום פסוקיות:** הזינו מפתח חינמי מ-[Google AI Studio](https://aistudio.google.com/apikey) בכרטיס **"בדיקת הקשר עם Gemini"** ולחצו **שמור** (ב-Chrome 138+ ניתן גם לעבוד מקומית עם **Gemini Nano** ללא מפתח, או במצב מילון מקומי בלבד).

---

## 5. קישור למאגר Git
* **GitHub Repository:** https://github.com/ella-weinroth-huji/BonusEx2 (ענף פיתוח מלא של חלק ג' וכל השדרוגים: `v2-llm`)

---

## 6. קישור לסרטון ההצגה (YouTube)
* **YouTube Video:** `[להדביק כאן את הקישור לסרטון הציבורי ב-YouTube לפני ההגשה]`
