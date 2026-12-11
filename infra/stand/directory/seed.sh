#!/bin/sh
# Test-plan org chart: Moscow/Sales, Moscow/IT, Kazan/Sales, Accounting; 12 users,
# including a disabled user, one without e-mail, and one located in CN=Users. Read-only account: svc-megabrain.
set -eu
BASE="DC=corp,DC=local"
ou() { samba-tool ou create "$1,$BASE" >/dev/null; }
ou "OU=Москва"; ou "OU=Продажи,OU=Москва"; ou "OU=ИТ,OU=Москва"
ou "OU=Казань"; ou "OU=Продажи,OU=Казань"
ou "OU=Бухгалтерия"
ou "OU=Service"

# user <login> <FirstName> <LastName> <OU relative to root or -> <department>
user() {
  if [ "$4" = "-" ]; then where=""; else where="--userou=$4"; fi
  if [ -n "$5" ]; then dept="--department=$5"; else dept=""; fi
  samba-tool user create "$1" "$DIRECTORY_USER_PASSWORD" --given-name="$2" --surname="$3" \
    --mail-address="$1@corp.local" ${dept:+"$dept"} ${where:+"$where"} >/dev/null
}
user ivanov    "Иван"     "Иванов"    "OU=Продажи,OU=Москва"  "Продажи"
user petrova   "Анна"     "Петрова"   "OU=Продажи,OU=Москва"  "Продажи"
user sidorov   "Пётр"     "Сидоров"   "OU=Продажи,OU=Москва"  "Продажи"
user smirnov   "Олег"     "Смирнов"   "OU=ИТ,OU=Москва"       "ИТ"
user kozlova   "Мария"    "Козлова"   "OU=ИТ,OU=Москва"       "ИТ"
user kuznetsov "Алексей"  "Кузнецов"  "OU=Продажи,OU=Казань"  "Продажи"
user galieva   "Алсу"     "Галиева"   "OU=Продажи,OU=Казань"  "Продажи"
user volkova   "Елена"    "Волкова"   "OU=Бухгалтерия"        "Бухгалтерия"
user morozov   "Дмитрий"  "Морозов"   "OU=Бухгалтерия"        "Бухгалтерия"
user lebedev   "Сергей"   "Лебедев"   "OU=Бухгалтерия"        "Бухгалтерия"
user orlov     "Николай"  "Орлов"     "-"                     ""
user nomail    "Без"      "Почты"     "OU=ИТ,OU=Москва"       "ИТ"

samba-tool user disable lebedev >/dev/null
# No e-mail: neither mail nor userPrincipalName.
cat > /tmp/nomail.ldif <<LDIF
dn: CN=Без Почты,OU=ИТ,OU=Москва,$BASE
changetype: modify
delete: mail
-
delete: userPrincipalName
LDIF
ldbmodify -H /var/lib/samba/private/sam.ldb /tmp/nomail.ldif >/dev/null
rm -f /tmp/nomail.ldif

samba-tool user create svc-megabrain "$DIRECTORY_READER_PASSWORD" --userou="OU=Service" --description="megabrain cortex: чтение каталога" >/dev/null
samba-tool user setexpiry svc-megabrain --noexpiry >/dev/null
