-- Looking a typed text up across every question.
--
-- Before a misspelt answer counts as a spelling of an answer, the server asks whether the text
-- is itself an answer to another question (engine/validate.js, answersAnotherQuestion): then it
-- is what the player meant. That lookup is by the text alone. The table's other indexes start
-- with the question or the answer, so without this one it reads every stored spelling of every
-- question, inside the transaction that scores the answer.
create index if not exists answer_aliases_text_idx on answer_aliases (alias_norm);
