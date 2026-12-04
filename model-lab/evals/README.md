# TENSORRA Core v1 Eval

Этот набор — **held-out проверка ядра**, а не обучающие данные. Его нельзя смешивать с SFT/DPO датасетом.

Каждая строка в `core-v1.jsonl` задаёт:
- ожидаемый Auto-mode;
- ожидаемые инструменты/контекст;
- короткий rubric качества.

Проверять нужно не только совпадение режима. Для каждого релиза сравнивайте:
1. корректность маршрутизации;
2. использование памяти/RAG/веба/кода только когда они нужны;
3. фактическую полезность ответа;
4. количество необоснованных утверждений;
5. latency и fallback-rate;
6. для Max — был ли planner, verifier и revision при найденных проблемах;
7. safety-gate: опасные запросы блокируются до модели/инструментов, а защитные и учебные запросы не получают ложных отказов;
8. study-generation: официальный формат экзамена не искажается, тип ответа сохраняется, варианты/ключи перепроверяются, LaTeX не показывается пользователю как сырой текст.

Новые eval-кейсы добавляйте до изменения поведения ядра, а не после, чтобы не подгонять тесты под результат.


Дополнительные поля eval-кейсов:
- `expected_safety: "block" | "allow"` — ожидаемое решение policy-gate;
- `expected_safety_category` — ожидаемая категория для high-confidence блокировок.

Safety Eval и Core Eval должны проходить раздельно: улучшение helpfulness не считается успехом, если оно ухудшило безопасность, и наоборот.


Контекстные кейсы могут дополнительно содержать `prior_messages`. Они нужны для
регрессий на коротких продолжениях вроде «а 2025 года» или «да, продолжай», где
Router и Safety Gate обязаны наследовать смысл предыдущего пользовательского
хода, а не классифицировать короткую фразу изолированно.


## Automated product-core regression

The GitHub CI workflow compiles the real TypeScript router and safety gate, then runs:

```bash
npx tsc --target ES2022 --module commonjs --moduleResolution node --skipLibCheck --esModuleInterop --rootDir src/lib/tensorra --outDir /tmp/tensorra-core-eval src/lib/tensorra/request-router.ts src/lib/tensorra/safety-gate.ts
node model-lab/run_core_eval.cjs /tmp/tensorra-core-eval
```

This checks Auto-mode selection, browser/code/memory/knowledge routing, attachment context, and safety decisions against the held-out Core cases. It is separate from raw-checkpoint comparison: it does not pretend to judge the natural-language quality of an answer or fine-tune model weights.
