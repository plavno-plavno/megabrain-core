import type { ModelRequest } from "./port.js";
import { currentRequest } from "./task-planning.js";

// Only a generic answer is safe in a shared thread. Never echo the user's text,
// inspect personal resources, or start a tool for these requests.
export function sharedGuidance(request: ModelRequest): string | undefined {
  const last = request.messages.at(-1);
  if (last?.role !== "user") return;
  const text = currentRequest(last.content).toLowerCase().replace(/ё/g, "е");
  const privateChat = /(?:секр[а-я]{1,9}|личн[а-я]*|приватн[а-я]*|конфиденциальн[а-я]*|закрыт[а-я]*)\s+(?:чат|тред|диалог|переписк|разговор)|(?:чат|тред|диалог|переписк)[а-я]*\s+(?:секр|приват|личн|закрыт)|никто кроме тебя|(?:поговори|обсуди|написа|пообща).{0,32}(?:наедине|в личк|тет-а-тет)|(?:private|secret|confidential) (?:chat|thread|conversation)|talk (?:to you )?privately/iu;
  const aboutPrivacy = /секр|приват|конфиденц|никто кроме|наедине|тет-а-тет|как |где |можно|можем|вид[ия]|созда|перей|откр|private|secret|confidential/iu;
  if (privateChat.test(text) && aboutPrivacy.test(text)) {
    return /[а-я]/u.test(text)
      ? "Этот тред виден участникам пространства. Для разговора со мной один на один откройте «Диалоги» → «+» (Новый диалог) в боковом меню. Коллеги не получают доступ к нему через пространство. Напишите там заново. Уже отправленное останется здесь. Личный диалог обрабатывается сервисом и моделью, поэтому не присылайте пароли и ключи."
      : "Space members can see this thread. For a one-on-one conversation with me, choose Conversations → + (New conversation) in the sidebar. Space membership does not grant access to it. Start fresh there. Posts already sent here remain visible. The service and model process personal messages, so keep passwords and keys out of chat.";
  }
  if (/^(?:@(?:атлас|atlas)[, ]+)?(?:но |а )?ты (?:же |уже |же уже )(?:прислал|отправил|напомнил)(?: мне)?(?: напоминание)?[.!? ]*$/u.test(text)) {
    return "Мой предыдущий ответ мог быть неточным. Повторно ничего не назначаю. Проверить статус и историю можно в личном разделе «Поручения».";
  }
}
