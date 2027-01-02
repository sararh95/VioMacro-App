# VioMacro bug list

Only open bugs. The closed ones and all old details are in [bug-history.md](bug-history.md).

State of 2026-12-31, code of PR 53.

## How to use it

- New bug: add one line with an ID, what the user sees, the severity and how it was found.
- Fixed: move the line to the history with the PR number. Delete nothing.
- "Read, not run" means: found by reading the code. Prove it with a failing test before any fix.

| Severity | Meaning |
|---|---|
| P0 | Data loss, private data visible, security, or the app is down |
| P1 | A daily step does not work and there is no way around it |
| P2 | A user can notice it; there is a way around it or it is rare |
| P3 | Small, very rare or only looks |

## Daily use: goals, settings and the weekly plan

| ID | What happens | Severity | State |
|---|---|---|---|
| DAILY-3 | A goal saved without a connection can later replace a newer goal from another device | P2 | Read, not run |
| DAILY-4, 5 | A draft of the week and a tick that waits can mix their versions, so a tick is repeated or lost | P2 | Read, not run. First prove it with a test |
| DAILY-6 | Swap removes a meal that another device marked as eaten in the meantime | P2 | Read, not run |
| DAILY-8 | The repair of incomplete macro settings can replace newer macros | P3 | Read, not run. Only accounts with incomplete macros |
| DAILY-12 | A weight is saved in the wrong unit when another device changed the unit | P2 | Read, not run |
| DAILY-13 | Two tabs with the same week replace each other's draft | P2 | Read, not run |
| DAILY-14 | A save in Settings that is refused after the page was left loses the draft. The same for the message of Confirm in the Planner | P2 | Read, not run |
| DAILY-17 | A macro target of 0 is shown as 150, 200 or 70 | P3 | Read, not run |
| DAILY-18 | Past days without a goal can get one when an old week is planned again | P3 | Read, not run |
| DAILY-19 | A goal that was cleared comes back in a new week | P3 | Read, not run |
| DAILY-22 | Settings allows up to 20,000 kcal and 2,000 g, a plan only 10,000 and 1,000 g | P3 | Read, not run |
| DAILY-23 | Confirm can bring back a tick that another device removed | P2 | Read, not run |
| DAILY-24 | The quick weight box can hold an older weight | P3 | Read, not run |
| DAILY-25 | Confirm can save the week when a tick was refused and the check after it timed out | P3 | Read, not run |
| DAILY-26 | A damaged saved week that holds ticks can stop the Progress page | P3 | Read, not run |
| WEIGHT-L1 | The weight chart gives every weigh-in the same distance, also when weeks lie between them. It says "Last 90 Days" but can show more | P3 | Read, not run |
| WEIGHT-L2 | The weight chart rounds its scale to whole numbers, so a small change shows the same number twice (180, 180, 181, 181, 182) | P3 | Seen live |
| PLANNER-TICK | Two quick ticks, the first one refused: the refused meal can still show as eaten | P3 | Seen in a test with a forced refusal |
| VM-054 | A tick can be lost when the page is closed although it warns that the tick is not saved yet | P2 | Part fixed. See the history |
| G35-L1 | Clone pressed right after a tick can say "Clone cancelled". The second press works | P3 | Read, not run |
| G35-L2 | Very slow connection: an empty week shows its loading state again and an open plan wizard loses its choices | P3 | Read, not run |
| G35-L3 | Ticks that wait in two weeks and a failed read: Confirm asks about another device although there was none | P3 | Read, not run |
| G35-L4 | A refused tick can stay on the screen after Discard when all later reads fail | P3 | Read, not run |
| G35-L5 | An open Planner does not show a change of another device by itself. Confirm asks | P3 | Known limit |
| G35-L6 | Very old meals without an id lose their tick on Confirm | P3 | Read, not run |
| G35-L7 | Batch Cook in a week with only protected days leaves a draft without a change | P3 | Read, not run |
| G35-L8 | A week in the oldest saved form can be replaced without a question when two devices save at once | P3 | Read, not run |
| G35-L9 (DAILY-7) | Two saves in the same millisecond are not told apart | P3 | Read, not run |
| PLAN-L1 | The Planner starts again at midnight on Sunday and closes a cooking screen that was opened from it | P3 | Read, not run |
| PLAN-L2 | Dashboard and Grocery can show last week's plan on Monday until a reload | P3 | Read, not run |
| PLAN-L3 | Old plans with incomplete day targets can stop the Dashboard or show NaN | P3 | Read, not run. No such plan is known |
| PLAN-L4 | A day holds one breakfast, one lunch and one dinner, so a main dish and a side dish cannot be planned together | P3 | Seen by hand. A choice for later |
| PLAN-L5 | A planned meal can be swapped but not removed from the day | P2 | Seen by hand. Swap is the way around |
| PLAN-L6 | A recipe that is changed after planning keeps its old name and calories in the plan | P3 | Seen by hand. Known limit. Swap the meal to refresh it |
| PLAN-L7 | When the browser cannot keep a local copy of the week, sign-out loses the unconfirmed week without a question | P2 | Read, not run. Only with a full or blocked browser store, or a damaged local copy |
| PLAN-L8 | The Planner and the Grocery list show "Fat Loss" or "Muscle Gain" from the two weights, also when the phase in Settings is Maintenance | P3 | Seen live. Only the label; the calories are right |
| GOAL-L2 | Plan Settings loses typed numbers when a waiting goal save arrives, and it cannot give the whole week the goal that it already shows | P3 | Second part seen by hand. Type another number first |
| SETTINGS-L1 | An empty number field stops the whole Settings save and the message does not name the field. Leaving Settings drops edits without a question | P3 | Seen by hand |
| SETTINGS-L2 | Allergies are saved, but nothing in the app uses them: no filter and no warning | P2 | Read in the code |
| G34, rest | A saved empty value for the macro grams stops every Settings save | P3 | Read, not run. No such account is known |
| VM-064 | Tablet: the action row of the Planner can cover the date and cut off Confirm | P3 | To check again: the row was changed in PR 15 |

## Recipes and cooking

| ID | What happens | Severity | State |
|---|---|---|---|
| UI-HEART | The heart on the recipe page is red for every recipe and does not work. The heart in the library works | P3 | Seen by hand |
| RECIPE-L1 | Enter in an ingredient box saves and closes the recipe form | P3 | Seen by hand |
| RECIPE-L2 | A tap on a planned snack opens Swap instead of the recipe | P3 | Seen by hand |
| RECIPE-L3 | A deleted recipe also deletes its photo, and a week that holds this meal then shows a letter and no photo | P3 | Read, not run |
| RECIPE-L4 | Recipe form: a photo that is still uploading replaces a later choice (Remove, or a typed link). When the form is closed first, the uploaded file stays without a recipe | P3 | Read, not run |
| IMPORT-L1 | A second import of the same cards with photos stores the photo files again. There are no double recipes | P3 | Seen in a test |
| IMPORT-L3 | Check only does not check that the photo opens | P3 | Read, not run |
| VM-057 | The preview in the recipe form keeps the old color group while macros are edited. The saved recipe is right | P3 | Still in the code |
| VM-051 | The text of the button Full Recipe is hard to read on a computer | P3 | Still in the code |
| GUIDED-GREEN | Guided Cooking still has some old green colors | P3 | Seen by hand |
| TIMER-L1 | A device clock that is set back can start a finished timer again. Decimal minutes look odd | P3 | Read, not run |

## Groceries and pantry

| ID | What happens | Severity | State |
|---|---|---|---|
| GROC-L1 | Add to List is refused when old and new items together are 500 or more. The list stays as it was | P3 | Calculated. Clear the list first |
| GROC-L2 | The list also counts meals that were already eaten | P3 | Read, not run. Can be a choice |
| G37-L1 | An amount that starts with a word ("about 3") is skipped. The message counts it but does not name it | P3 | Read, not run |
| G37-L2 | The same food can be two rows in two units. Both amounts are right | P3 | Seen by hand |
| G37-L3 | Amounts such as "1,000", "~3" or "2 dozen" are skipped and counted | P3 | Checked with 52 typed amounts |
| GA11, rest | "100% orange juice" is read as an amount in the quick add | P3 | See the history |
| GB6, rest | Pantry quick add does not read a decimal comma as a number | P3 | See the history. Belongs to BUG-004 |
| BUG-004 | Most Pantry controls are not built yet and say "Coming Soon" | P2 | Waits for a decision |
| VM-034 | Pantry puts eggplant in Proteins and spice in Freezer | P3 | Still in the code. Belongs to BUG-004 |
| VM-045 | Pantry: when a part of more than 400 items is saved, the message says that nothing was saved | P3 | Still in the code. Belongs to BUG-004 |
| PANTRY-L1 | A refused pantry save or delete shows no message: the reload right after it clears the text. In a paste, one wrong line stops its whole group of 400 lines and nothing says so. The typed text stays in the box. With more than 400 lines the first group can be saved already, and a second try doubles it | P2 | Save seen by hand, the rest read in the code |

## Start, sign-in and other pages

| ID | What happens | Severity | State |
|---|---|---|---|
| SLOW-NET | Very slow internet: the first load waits at "Checking your sign-in", or shows Retry. Retry works | P3 | Seen by hand |
| AUTH-L1 | A forgotten password cannot be reset. The button says "Coming Soon" | P2 | Seen by hand. Sign-in with Google is not affected |
| AUTH-L2 | The question before sign-out knows only saves that wait in this tab. It does not know: a waiting save in another tab, a refused check-in or sleep entry that waits for a second try, a running Confirm Plan, Add to List or recipe delete. After a change of account in the same tab it can ask without need | P2 | Read, not run |
| PHOTO-LOAD | The first open loads many recipe photos at full size | P3 | Part fixed: photos load when they come into view (PR 43), new photos are stored smaller (PR 52). Photos from before are still large |
| VM-061 | Labels in sign-in, profile, check-in and sleep log do not belong to their fields for screen readers | P3 | Still in the code |
| VM-062 | Phone: "Calculate Needs" is cut off in the welcome setup | P3 | Seen by hand at 375 px |
| SLEEP-L1 | Log Sleep keeps yesterday's date on a page that stays open past midnight | P3 | Seen by hand |
| SLEEP-L2 | The sleep bars of the week show only when today has a sleep value above 0 | P3 | Seen in a test, the 0 read in the code |
| BUG-024 | Some messages are plain browser boxes (20 places) | P3 | Works. A choice for later |

## Server

| ID | What happens | Severity | State |
|---|---|---|---|
| BUG-010 | Two medium notices for packages of the server part (qs, uuid). The AI functions are off | P3 | Update with the next server release |
| AI-L1 | A late AI answer can replace a newer draft, and the AI week replaces a week with meals without a question | P3 | AI is off. Fix before it goes on |
| BUG-009 | The search by meaning has no live index | P3 | Off. The normal search works |
| VM-058 | The lint command of the server part checks no files | P2 | Still in the code |

## Tests only

| ID | What happens | Severity | State |
|---|---|---|---|
| T1, part b | The test for a refused tick failed once in many runs | P3 | See the history |
| G22A-TIMEOUT | One browser test has a time limit of 90 seconds without a reason | P3 | To check |
| G36-L1 | The Batch Cook tests check an eaten meal only on Monday | P3 | Read |
| VM-035 | Local tests: a page once waited 10 seconds for its data | P3 | Cause not proved |
| VM-041 | Local tests: a request for favicon.ico is not found | P3 | Harmless |
| VM-049 | A count after a reload can be read too early | P3 | Not seen again |
| VM-052 | The test warning covers the lower edge of the menu on a computer. The live app has no such warning | P3 | Tests only |
| VM-056 | When the test browser cannot start, the test server stays open | P3 | Still in the code |
| VM-066, 068, 070, 071 | Four single observations of the test browser from October | P3 | Not seen again. See the history |
