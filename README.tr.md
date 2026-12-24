# runthere

[English](README.md)

`runthere` bir komutu (test, tip denetimi, derleme gibi) yerel ağınızdaki ikinci bir bilgisayarda çalıştırır. Git çalışma klasörünüzün o anki halini, commit edilmemiş değişikliklerle birlikte gönderir. Çıktıyı ve çıkış kodunu terminalinize getirir. Araç, bağımlılığı olmayan tek bir Node.js dosyasıdır.

**Durum:** otomatik testler geçti ve iki Windows 10 bilgisayar arasında yapılan kısa bir deneme sorunsuz tamamlandı. Başka ortamlarda henüz deneyim yok. Ayrıntı için [Denenen ve denenmeyen ortamlar](#denenen-ve-denenmeyen-ortamlar) bölümüne bakın.

```sh
node ../runthere/runthere.cjs npx tsc --noEmit
```

## Hızlı başlangıç

`setup-remote.ps1` uzak bilgisayarı hazırlar, `--setup` kendi bilgisayarınızı ona bağlar.

**Neler denendi.** Denemeler bu sürümün daha eski bir hâliyle yapıldı. Aksi yazılmadıkça GitHub'ın geçici Windows Server makinelerinde, iki taraf aynı makinedeyken yapıldı. Betiği çalıştırmadan önce okuyun. Elle yapılan adımlar [Elle kurulum](#elle-kurulum) bölümündedir.

- Yönetici hesabıyla `--setup`, anahtar dosyasının izinleri, takma adla giriş, `--doctor` ve çıkış koduyla birlikte gerçek bir iş Server 2022 ve 2025'te geçti. Parolayı bir sözde terminale insan değil, bir program yazdı.
- `setup-remote.ps1` ile sıfırdan ilk kurulum Server 2022'de geçti. Server 2025 SSH sunucusuyla gelir: o hâlden kurulum geçti, sunucuyu kaldırıp yeniden kurmak 7 dakikalık sürede bitmedi.
- Standart hesap, ayrı bir Windows 10 bilgisayarda, önceki bir sürümle ve `ssh`'in önüne konan küçük bir programla denendi. O denemede parolayı dosyalarda arayan tarama 6 kilitli dosyayı okuyamadı.
- İki Windows 10 bilgisayar arasında bir insan yönetici hesabıyla `--setup` çalıştırdı ve parolayı kendisi yazdı. Komut sorunsuz bitti, parolasız giriş çalıştı.
- **Denenmedi:** Windows 10 ya da 11'de sıfırdan ilk kurulum (betik orada yalnız `-WhatIf` ile ve değişiklik gerektirmeyen bir bilgisayarda çalıştı) ve iki ayrı makine arasında güvenlik duvarı kuralı.
- **Bu denemelerden sonra eklendi, yalnız otomatik testlerle denetlendi:**
  - Ortak yönetici anahtar dosyasındaki bir anahtar o bilgisayardaki bütün yönetici hesaplarına giriş sağlar. `setup-remote.ps1` ve `--setup` bunu onaydan önce söyler.
  - Bu dosya boş değilse ve yönetici olmayan bir hesap ona yazabiliyorsa ya da sahibiyse ikisi de durur, dosyaya dokunmaz. `setup-remote.ps1` bunu `-PublicKeyFile` verdiğinizde denetler.
  - `setup-remote.ps1` bağlantıyı engelleyen güvenlik duvarı kuralında ve yerel ağ dışındaki adreslere de izin veren kapalı kuralda durur.

**1. Uzak bilgisayarda betiği indirin ve okuyun.**

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
```

**2. Uzak bilgisayarda önce plana bakın, sonra uygulayın.** `-WhatIf` yalnız okur ve planı gösterir.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Ardından PowerShell'i yönetici olarak açın, aynı klasöre geçin ve çalıştırın:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

Betik planı yeniden gösterir ve bir şeyi değiştirmeden önce sorar. `-Yes` soruyu atlar. Yalnız eksik olanı değiştirir:

- Windows'un isteğe bağlı özelliği olan OpenSSH sunucusunu kurar.
- SSH bağlantısına (22 numaralı kapı) yerel alt ağdan izin verir. Daha az adrese izin veren bir kurala adres eklemez. Etkin ağ Public (ortak ağ) olarak işaretliyken betik kuralı oluşturur ya da daraltırsa kural o profili de kapsar ve betik bunu yazar.
- Windows PowerShell'i giriş kabuğu yapar. **Bu ayar o makinedeki bütün SSH girişlerini etkiler.**
- SSH servisini başlatır ve kendiliğinden açılacak şekilde ayarlar.
- `-PublicKeyFile` ile açık anahtar verirseniz onu ekler.

SSH'nin parola kabul edip etmediğini değiştirmez. Git ve Node.js kurmaz, eksikse söyler. Sonunda gönderen bilgisayarda yazılacak komutu, uzak bilgisayarın parmak izini ve bir şey değiştirdiyse geri alma komutlarını yazar. Çıkış kodu 0 tamamlandı, 1 hata, 2 onaylanmadı demektir.

**3. Gönderen bilgisayarda betiğin yazdığı komutu çalıştırın.** `ssh` soru sorabileceği için PowerShell ya da `cmd` penceresinde çalıştırın.

```sh
node ../runthere/runthere.cjs --setup <account>@<address>
```

Önce planı gösterir ve sorar. SSH anahtarı yoksa üretir, açık anahtarı uzak bilgisayara koyar ve takma adı `~/.ssh/config` dosyasına ekler. Hesap yöneticiyse anahtar o bilgisayardaki bütün yönetici hesaplarına giriş sağlar. Parolayı yalnız `ssh` sorar, araç onu okumaz ve saklamaz. Parolayı yazarken ekranda hiçbir şey görünmez. İlk bağlantıda `ssh` bir parmak izi gösterir. Yalnız betiğin yazdığıyla aynıysa devam edin. `--dry-run` hiçbir şeyi değiştirmeden planı gösterir, `--yes` planı sormadan onaylar.

**4. Kurulumu denetleyin.** `--setup` sonunda bu denetimi kendisi çalıştırır. İstediğiniz zaman deponuzun içinde yeniden çalıştırabilirsiniz:

```sh
node ../runthere/runthere.cjs --doctor
```

**Parolasız hesap.** Windows böyle bir hesaba parolayla SSH girişi vermez. Önce gönderen bilgisayarda [elle kurulumun 2. adımındaki](#2-ssh-anahtarı) `ssh-keygen` komutuyla `runthere_ed25519` adlı anahtarı üretin. Uzak bilgisayara yalnız `.pub` dosyasını kopyalayın ve betiğe verin:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile .\runthere_ed25519.pub
```

Sonra `--setup` komutunu yukarıdaki gibi çalıştırın.

## Ne zaman işe yarar

- Aynı ağda ikinci bir Windows bilgisayarınız varsa ve ağır kontrollerin orada çalışmasını istiyorsanız.
- Değişiklikleri commit etmeden ya da push etmeden önce denemek istiyorsanız.
- Birkaç Git worktree ile çalışıyor ve her birini ayrı denetlemek istiyorsanız.

## Ne zaman işe yaramaz

- Komutun yerel dosyalarınızı değiştirmesi gerekiyorsa. Uzakta yapılan değişiklikler uzakta kalır.
- Komut etkileşimli bir terminal istiyorsa.
- Uzak bilgisayarda Linux ya da macOS varsa. Uzak tarafta yalnızca Windows desteklenir.
- İki bilgisayar aynı yerel ağda değilse. İnternet üzerinden kullanım desteklenmez.

## Gereksinimler

**Gönderen bilgisayar**

- Node.js 18 veya üzeri
- Git
- OpenSSH istemcisi (`ssh` ve `scp`)
- En az bir commit içeren bir Git deposu

**Uzak bilgisayar**

- OpenSSH sunucusu çalışan ve SSH oturum kabuğu Windows PowerShell olan bir Windows bilgisayar
- Hiçbir şey sormadan çalışan, anahtarla SSH girişi
- Git ve projenizin ihtiyaç duyduğu araçlar. Varsayılan ayarlar Node.js ve npm kullanır.

Başlamadan önce [Denenen ve denenmeyen ortamlar](#denenen-ve-denenmeyen-ortamlar) bölümüne bakın.

## Elle kurulum

**1. ve 2. adımdaki komutlar bu halleriyle hiçbir bilgisayarda çalıştırılmadı.** 1. adım ve 2. adımın son bloğu yönetici yetkisi ister ve sistem ayarlarını değiştirir. Çalıştırmadan önce okuyun.

### 1. Uzak bilgisayarda SSH sunucusu

Bilgisayar gereksinimleri zaten karşılıyorsa bu adımı atlayın. Karşılamıyorsa uzak bilgisayarda PowerShell'i yönetici olarak açın. İlk blok OpenSSH sunucusunu kurar ve güvenlik duvarı kuralına bakar. Kural yoksa yalnız yerel alt ağdan bağlantıya izin veren bir kural oluşturur. Var olan kuralı yalnız gösterir.

```powershell
$cap = Get-WindowsCapability -Online | Where-Object Name -like 'OpenSSH.Server*' | Select-Object -First 1
Add-WindowsCapability -Online -Name $cap.Name

$name = 'OpenSSH-Server-In-TCP'
$rule = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
if ($rule) {
  $rule | Format-List Name, Enabled, Direction, Action, Profile
  $rule | Get-NetFirewallPortFilter | Format-List Protocol, LocalPort
  $rule | Get-NetFirewallAddressFilter | Format-List RemoteAddress
} else {
  New-NetFirewallRule -Name $name -DisplayName 'OpenSSH Server (sshd)' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Private,Domain -RemoteAddress LocalSubnet
}
```

Yeni kural yalnız özel ve etki alanı ağlarında çalışır. `Get-NetConnectionProfile` etkin ağı `Public` gösteriyorsa SSH bağlantıları engelli kalır. O ağa güveniyorsanız ağı özel olarak işaretleyin: `Set-NetConnectionProfile -InterfaceAlias '<InterfaceAlias>' -NetworkCategory Private`

Blok bir kural gösterdiyse onu kurulum ya da başka biri oluşturmuştur. Devam etmeden önce istediğinizle karşılaştırın:

- Kural `Inbound`, `Allow`, `TCP` ve 22 numaralı kapı olmalı. Değilse başka bir amaçla konmuştur ya da SSH'yi engelliyordur. Nedenini öğrenmeden değiştirmeyin.
- `RemoteAddress` `Any` ise bilgisayara ulaşabilen her adres bağlanabilir. Şu komut kuralı yerel alt ağa daraltır: `Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -RemoteAddress LocalSubnet`
- `RemoteAddress` belirli adresler yazıyorsa dokunmayın. `LocalSubnet` listedekinden fazla bilgisayara izin verebilir. Yalnız gönderen bilgisayarın listede olduğuna bakın.
- `Profile` etkin ağın türünü içermiyorsa (`Get-NetConnectionProfile` gösterir) kural o ağda işe yaramaz. Profil eklemek kuralı genişletir. `Public` profilini yalnız güvendiğiniz bir ağda ekleyin.
- `Enabled` `False` ise kuralı `Enable-NetFirewallRule -Name OpenSSH-Server-In-TCP` ile açın, ama önce adresleri doğru olsun.

Ardından oturum kabuğunu PowerShell yapın ve sunucuyu başlatın:

```powershell
if (-not (Test-Path 'HKLM:\SOFTWARE\OpenSSH')) { New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' }
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -PropertyType String -Force `
  -Value "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"

Set-Service sshd -StartupType Automatic
Restart-Service sshd
```

Oturum kabuğu ayarı o bilgisayardaki bütün SSH girişleri için geçerlidir.

### 2. SSH anahtarı

Gönderen bilgisayarda bir anahtar oluşturun ve açık kısmını ekrana yazdırın. `runthere` anahtar parolası sorusuna cevap veremez. Bu yüzden parolasız bir anahtar ya da SSH agent'a yüklenmiş bir anahtar kullanın.

```sh
ssh-keygen -t ed25519 -f "$HOME/.ssh/runthere_ed25519"
cat "$HOME/.ssh/runthere_ed25519.pub"
```

Ekrana gelen satırı, uzak bilgisayarda giriş yaptığınız hesabın türüne uyan dosyaya ekleyin.

- Standart hesap: `%USERPROFILE%\.ssh\authorized_keys`
- Yönetici hesabı: `C:\ProgramData\ssh\administrators_authorized_keys`. **Bu dosyadaki bir anahtar o bilgisayardaki bütün yönetici hesaplarına giriş sağlar.** Daha dar yetki istiyorsanız standart hesap kullanın.

Aşağıdaki komutlar önce dosyanın son satırı açık kaldıysa onu bitirir. Yoksa yeni anahtar bir öncekine yapışır.

Standart hesap için uzak bilgisayarda o hesapla oturum açıp PowerShell'de şunu çalıştırın:

```powershell
$file = "$env:USERPROFILE\.ssh\authorized_keys"
New-Item -ItemType Directory -Force (Split-Path $file)
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<ekrana gelen satır>' -Encoding ascii
```

Yönetici hesabı için PowerShell'i yönetici olarak açın. Dosyada zaten anahtar olabilir. Önce anahtarlara, dosyanın sahibine ve izinlerine bakın:

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if (Test-Path $file) { Get-Content $file; Get-Acl $file | Format-List Owner, AccessToString }
```

Devam etmeden önce tanımadığınız her anahtarı silin. Dosyanın sahibi yönetici olmayan bir hesapsa ya da böyle bir hesap dosyaya yazabiliyorsa özellikle dikkat edin: o hesap bir anahtar eklemiş olabilir. Sonra anahtarınızı ekleyin ve izinleri kilitleyin:

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<ekrana gelen satır>' -Encoding ascii
icacls $file /setowner '*S-1-5-32-544'
icacls $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'
icacls $file
```

Son komut `NT AUTHORITY\SYSTEM` ve `BUILTIN\Administrators` dışında bir hesabı hâlâ gösteriyorsa (başka dildeki bir Windows'ta bu iki ad çevrilmiş yazar) onu `icacls $file /remove '<hesap>'` ile kaldırın.

### 3. Gönderen bilgisayarda SSH takma adı

`~/.ssh/config` dosyasına bir blok ekleyin. `RUNTHERE_HOST` ortam değişkeni başka bir ad vermedikçe araç `runthere` takma adını kullanır.

```
Host runthere
  HostName 192.0.2.10
  User builder
  IdentityFile ~/.ssh/runthere_ed25519
  IdentitiesOnly yes
```

`192.0.2.10` ve `builder` örnektir. Yerlerine uzak bilgisayarın IPv4 adresini ve hesap adını yazın. O bilgisayarda `ipconfig` adresi, `whoami` ise ters eğik çizgiden sonra hesap adını gösterir.

Bir kez elle bağlanıp sunucu anahtarını onaylayın. Önce denetlemek için uzak bilgisayarda `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` çalıştırıp parmak izini karşılaştırın. Bağlantı komutu, SSH oturumunda Git ve Node.js'in bulunup bulunmadığını da gösterir.

```sh
ssh runthere "git --version; node --version"
```

### 4. Araç

Kurulacak bir paket yok. `runthere.cjs` dosyasını bu depodan alıp istediğiniz bir klasöre koyun ve `node` ile çağırın. Örneklerde `runthere` klasörü proje klasörünüzün yanında duruyor: `~/projects/runthere` ve `~/projects/app`.

## İlk çalıştırma

Varsayılan ayarlar paketleri `npm ci` ile kurar ve bu komut `package-lock.json` dosyası ister. Projenizde bu dosya yoksa önce `runthere.json` içinde `install` ve `dependencyFiles` alanlarını ayarlayın. Proje paket gerektirmiyorsa `"install": []` yazın. Ayrıntı için [Ayarlar](#ayarlar) bölümüne bakın.

Şu komutları deponuzun içinde çalıştırın.

```sh
node ../runthere/runthere.cjs --doctor
node ../runthere/runthere.cjs --check
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node --version
```

`--check` cevabı şu biçimde bir satırla başlar:

```
runthere: REMOTE-PC, free disk 210 GB, main copy C:\...\app : missing (created by the first run)
```

- `--check` bağlantıyı ve oturum kabuğunu dener. Sonra boş disk alanını, projenin ana kopyasının (aracın orada tuttuğu klon) olup olmadığını, uzak bilgisayarın `origin` adresine ulaşıp ulaşamadığını ve önceki işlerden kalan süreçleri yazar. Projeye ait bir komut çalıştırmaz. Bunun için kendini silen geçici bir betik yükler. Hiçbir işi ve çalışma kopyasını değiştirmez.
- `--dry-run` bir sonraki gönderimdeki commit edilmemiş dosyaları, commit'leri ve paket boyutunu listeler. Gizli dosya denetiminin ya da boyut sınırının gönderimi durdurup durdurmayacağını da gösterir. Dosya göndermez, projeye ait bir komut çalıştırmaz. Gönderim durdurulacak olsa bile çıkış kodu 0 olur.
- İlk gerçek çalıştırma Git geçmişinin tamamını gönderir, ana kopyayı oluşturur ve paketleri kurar. Komutlar onun yanındaki ayrı çalışma kopyalarında çalışır. Sonraki çalıştırmalar yalnızca uzak bilgisayarda olmayan commit'leri gönderir.
- `node --version` çalışıyorsa yerine kendi kontrolünüzü yazın, örneğin `npx tsc --noEmit`.

### Kurulum denetimi

`--doctor` kurulumun iş göndermeye hazır olup olmadığını yazar. Sizin bilgisayarınızda Node.js, Git, `ssh`, depo, ayarlar, SSH takma adı ve bağlantı denetlenir. Uzak bilgisayarda oturum kabuğu, Windows PowerShell, Git, Node.js, boş disk alanı, saat farkı, ana kopya ve `origin` erişimi denetlenir.

- Her denetim bir satır yazar: `OK`, `WARNING`, `ERROR` ya da `SKIPPED`, ardından bir kimlik ve bir metin. Altında `what to do:` ile başlayan bir satır olabilir. Son satır `summary:` ile başlar.
- Kimlikler sabittir ve her biri her çalıştırmada tam bir kez yazılır.
- Hata yoksa çıkış kodu 0'dır (uyarı olabilir). Hatadan ya da yarım kalan cevaptan sonra 125, `ssh` bağlanamadığını bildirirse 255 olur. Bağlantı denemesi zaman aşımına uğrarsa ya da `ssh` başlatılamazsa kod 125'tir.
- Komut almaz ve depo dışında da çalışır.
- Araç iki bilgisayarda da hiçbir şey yazmaz. Betik dosyası yüklemez, çalışma kopyası kilitlemez, iş kaydına ekleme yapmaz, adres önbelleğine ve `known_hosts` dosyasına dokunmaz. Tanınmayan bir sunucu anahtarı kabul edilmez. PowerShell oturum kabuğu olarak açılırken kendi dosyalarını tutabilir.
- Hiçbir şey yazılmadığı için uzak bilgisayardaki yazma izni denenmez. `remote.write` her zaman `SKIPPED` olur.

## Günlük kullanım

Seçenekler komuttan önce yazılır. Araya `--` koyabilirsiniz.

Tek komut çalıştırın. Komut, bulunduğunuz klasörün uzaktaki karşılığında başlar.

```sh
node ../runthere/runthere.cjs npx vitest run
```

Tek gönderimle birkaç kontrol çalıştırın. Her parametre bir `cmd.exe` komut satırıdır. Biri başarısız olsa da kalanlar çalışır. Çıkış kodu, başarısız olan ilk komutunkidir.

```sh
node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run" "npx eslint ."
```

Sonuç dosyalarını geri getirin. Komut başarısız olsa bile dosyalar `~/runthere-results/<proje>/<iş numarası>` klasörüne kopyalanır. Yalnızca o çalıştırma sırasında yazılan dosyalar alınır.

```sh
node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage
```

Dakika olarak süre sınırı verin.

```sh
node ../runthere/runthere.cjs --timeout 20 npm run build
```

Bütün gönderen bilgisayarların son işlerine bakın, ardından bir işin çıktısının son satırlarını okuyun. İş numarası `--history` tablosunun son sütunundadır.

```sh
node ../runthere/runthere.cjs --history --limit 10
node ../runthere/runthere.cjs --show-output <iş numarası>
```

İptal için Ctrl+C'ye basın. İş uzak bilgisayarda da durdurulur. O anda uzak bilgisayara ulaşılamıyorsa iş orada `--grace` ile verilen süre dolunca durur. Komut ya da sıranın tamamı bittiğinde açık kalan süreçler kapatılır.

### Seçenekler

| Seçenek | Anlamı |
|---|---|
| `--doctor` | Kurulumun iş göndermeye hazır olup olmadığını yazar. Hiçbir şeyi değiştirmez. |
| `--setup [<account>@<address>]` | Bu bilgisayarı uzak bilgisayara bağlar: SSH anahtarı, SSH takma adı, kurulum denetimi. Planı gösterir ve yazmadan önce sorar. |
| `--yes` | `--setup` ile: planı sormadan onaylar. |
| `--check` | Bağlantıyı ve uzak bilgisayarın durumunu denetler |
| `--dry-run` | Ne gönderileceğini gösterir |
| `--sequence` | Birkaç komut satırını sırayla çalıştırır. `--stdin` ya da `--route` ile birlikte kullanılamaz. |
| `--collect <yol>` | Bir sonuç dosyasını ya da klasörünü geri getirir. Yol, depo köküne göre yazılır. Birden çok kez verilebilir. |
| `--stdin` | Standart girdiyi de gönderir. Komut onu kendi girdisi olarak okur. |
| `--timeout <dk>` | Komut başına süre sınırı |
| `--grace <sn>` | Bağlantı koptuktan sonra işin ne kadar sürebileceği |
| `--allow-secret <yol>` | Adı gizli dosyaya benzeyen yeni bir dosyaya bu seferlik izin verir. Yol ya da desen alır. Birden çok kez verilebilir. |
| `--name <ad>` | İş kaydındaki ad ve tercih edilen çalışma kopyası. Varsayılanı dal adıdır. `..` içeremez ve `.lock` ile bitemez. |
| `--history` | Son işler, varsayılan olarak 20 tane. `--limit <N>`, `--computer <ad>` ve `--raw` (JSON satırları) ile kullanılabilir. `--limit` verilmezse `--raw` bütün işleri yazar. |
| `--show-output <iş numarası>` | Bir işin çıktısının son 200 satırı |
| `--source <ad>` | İş kaydına yazılan kaynak: `hook`, `pre-push`, `bridge` (aracı çağıran başka bir program) ya da `manual` |
| `--route` | Ayarlara göre uzakta ya da yerelde çalıştırır. Aşağıda anlatılıyor. |
| `--hook` | Kodlama ajanları için komut öncesi kanca. Aşağıda anlatılıyor. |
| `--link-deps` | Bağımlılık dosyaları aynıysa ana worktree'nin `node_modules` klasörünü bu worktree'ye bağlar |
| `--help` | Kullanım metnini gösterir |

Bazı seçenekler birbirini dışlar. `--doctor`, `--check`, `--history`, `--show-output`, `--hook` ve `--link-deps` komut almaz. Birbirleriyle ya da `--route`, `--dry-run`, `--sequence` ile birlikte kullanılamaz. `--limit`, `--computer` ve `--raw` de `--history` sayılır. Böyle bir çağrı 2 çıkış koduyla biter ve ne uzakta ne yerelde bir şey çalışır. `--route --dry-run` ile `--sequence --dry-run` geçerlidir.

### Çıkış kodları

Komutunuzun çıkış kodu değiştirilmeden döner. `runthere` kendisi şu kodları kullanır:

| Kod | Anlamı |
|---|---|
| 1 | `--link-deps` bağlamadı: ana worktree'de `node_modules` yok ya da bağımlılık dosyaları farklı |
| 2 | Yanlış kullanım (birlikte kullanılamayan seçenekler dahil) ya da geçersiz ayar |
| 121 | Süre sınırı aşıldı, iş durduruldu |
| 122 | Sonuç belirsiz. İş başladı ya da başlamış olabilir, sonra bağlantı koptu. Yinelemeden önce `--history` ile bakın. |
| 125 | Aktarım ya da hazırlık başarısız oldu, gizli dosya denetimi ya da boyut sınırı gönderimi durdurdu veya `--doctor` bir hata buldu |
| 130 | Ctrl+C ile iptal edildi |
| 255 | Bağlantı yok |

Bir komut bu sayılardan birini kendisi de döndürebilir. Ekrandaki iletiler ve `--history` hangisi olduğunu ayırt etmeye yardım eder.

## Ayarlar

Ayar dosyası zorunlu değildir. Ayarlar `runthere.json` dosyasında, `runthere` bölümünde durur. Araç önce depo köküne, sonra üst klasörlere bakar. `--route` ve `--hook` aramaya bulunulan klasörden başlar. Tanınmayan bir alan hata sayılır. `--route` ve `--hook` ise geçersiz ayarda yalnızca bir ileti yazar. O durumda `--route` komutu yerelde çalıştırır, `--hook` komuta izin verir.

```json
{
  "runthere": {
    "prepare": ["node scripts/prepare.js"],
    "collect": ["coverage"],
    "timeoutMinutes": 60
  }
}
```

| Alan | Varsayılan | Anlamı |
|---|---|---|
| `remoteFolder` | origin adresindeki ad, yoksa depo klasörünün adı | Uzak bilgisayardaki ana kopyanın adı |
| `install` | `["npm ci --no-audit --no-fund --loglevel=error"]` | Paket kurma komutları. `[]` paket kurmayı ve bağlamayı kapatır. |
| `prepare` | `[]` | Her işten önce çalışan komutlar. Aynı komut yeniden çalışınca sorun çıkmamalı. |
| `env` | `{}` | Uzaktaki iş için ortam değişkenleri |
| `dependencyFiles` | `["package-lock.json"]` | Bu dosyalar ana kopyadakinden farklıysa çalışma kopyasına ayrı paket kurulur |
| `memoryMb` | `8192` | Node.js yığın belleği (heap) sınırı. `env` içinde `NODE_OPTIONS` yoksa bu değişkenle verilir. |
| `slots` | `4` | Gönderen bilgisayar başına yeniden kullanılan çalışma kopyası sayısı, en çok 16 |
| `fetchOrigin` | `true` | Uzak bilgisayar push edilmiş commit'leri `origin` üzerinden kendisi çeker |
| `timeoutMinutes` | `180` | Komut başına süre sınırı |
| `prepareTimeoutMinutes` | `30` | Kurulum ya da hazırlık adımı başına süre sınırı |
| `disconnectGraceSeconds` | `300` | Bağlantı koptuktan sonra işin ne kadar süreceği. `0` işi hemen durdurur. |
| `collect` | `[]` | Her işten sonra geri getirilecek yollar. `--collect` bu listenin yerine geçer. |
| `collectLimitMb` | `200` | Geri getirilen dosyaların toplam boyut sınırı |
| `collectLimitFiles` | `5000` | Geri getirilen dosyaların toplam sayısı |
| `allowSecrets` | `[]` | Adı gizli dosyaya benzese de gönderilebilecek dosyalar |
| `sendWarnMb` | `20` | Paket bundan büyükse uyarır. `0` kapatır. |
| `sendLimitMb` | `0` | Paket bundan büyükse durdurur. `0` kapatır. İlk kurulum hiçbir zaman durdurulmaz. |
| `cleanOnBranchChange` | `[".env", ".env.local"]` | Çalışma kopyası başka bir dala geçince silinen, Git'in yok saydığı dosyalar |
| `remoteOnlyComputers` | `[]` | Kancanın ağır komutları reddettiği bilgisayarlar |
| `strictComputers` | `[]` | `remoteOnlyComputers` içinden daha katı kurallı bilgisayarlar. `--route` yalnızca bunlarda uzakta çalıştırır. |
| `heavyPatterns` | `[]` | Kancanın ağır sayacağı ek komutlar için düzenli ifadeler |

### Ortam değişkenleri

| Değişken | Anlamı |
|---|---|
| `RUNTHERE_HOST` | Uzak bilgisayarın SSH takma adı. Varsayılanı `runthere`. |
| `RUNTHERE_ADDRESS` | Uzak bilgisayarın sabit adresi. `-` adres aramasını kapatır. |
| `RUNTHERE_COMPUTER` | Gönderen bilgisayarın çalışma kopyalarında ve kayıtta görünen adı |

### `--route` ve `--hook`

**Varsayılan ayarlarla iki seçenek de uzağa komut göndermez.** `remoteOnlyComputers` ve `strictComputers` listeleri başlangıçta boştur. Bu durumda `--hook` her komuta izin verir, `--route` ise komutu kendi bilgisayarınızda çalıştırır. Yerelde çalışan işte gizli dosya denetimi, süre sınırı ve iş kaydı devrede değildir.

Açmak için gönderen bilgisayarın adını listelere ekleyin. Bu, işletim sisteminde ayarlı olan addır. `RUNTHERE_COMPUTER` burada adı değiştirmez.

```json
{
  "runthere": {
    "remoteOnlyComputers": ["my-laptop"],
    "strictComputers": ["my-laptop"]
  }
}
```

`--route <komut>` pre-push kancası gibi betikler içindir. İki listede de adı geçen bilgisayarda komutu uzakta çalıştırır. Uzak bilgisayara ulaşılamazsa uyarı yazar ve komutu yerelde çalıştırır. Uzakta başlamış bir iş yerelde yinelenmez.

`--hook`, `PreToolUse` biçimini destekleyen kodlama ajanları için komut öncesi kancadır. Nasıl tanıtılacağı kullandığınız ajana bağlıdır.

- **Girdi.** Standart girdiden `tool_name`, `tool_input.command` ve `cwd` alanlarını taşıyan bir JSON nesnesi okur, `Bash` ve `PowerShell` adlı araçlara bakar.
- **Neyi reddeder?** `remoteOnlyComputers` listesindeki bir bilgisayarda ağır komutu reddeder ve uygun `runthere` komutunu önerir. `tsc`, tam `jest`, `vitest` ve `eslint` çalıştırmaları, `next build` ve `playwright test` ağır sayılan komutlar arasındadır. Bir kabuğa metin olarak verilen komut da denetlenir, örneğin `bash -c`, `cmd /c` ya da `powershell -Command` ile verilen. `strictComputers` listesinde de adı geçen bilgisayarda tek test dosyası, adı verilen dosyalarda `eslint` ve paket kurulumu da ağır sayılır.
- **Neye izin verir?** Uzak bilgisayar cevap vermezse kanca bir bildirimle komuta izin verir. İçinde `RUNTHERE_LOCAL=1` geçen komut denetlenmez.

## Nasıl çalışır

1. Çalışma klasörünün hali, ayrı bir Git indeksiyle bir commit'e dönüşür. Dosyalarınız, indeksiniz ve dalınız olduğu gibi kalır.
2. `origin` bir HTTPS ya da GitHub adresiyse uzak bilgisayar oradan çekmeyi dener. Hala eksik olan commit'ler Git bundle olarak `scp` ile gönderilir.
3. Boş bir çalışma kopyası seçilir ya da yenisi oluşturulur. Hepsi doluysa iş bekler.
4. Bağımlılık dosyaları aynıysa paketler ana kopyadan bağlanır. Farklıysa çalışma kopyasına kurulur.
5. Komut normalin altında bir öncelikle çalışır. Çıktısı, hata çıktısı dahil, terminalinize aktarılır.

İş kaydındaki ad, bilgisayar adı ile dal adından ya da `--name` değerinden oluşur. Hangi çalışma kopyasının tercih edileceğini de bu ad belirler. 60 karakterden uzun bir ad kısaltılır ve tam adın özetini alır. Böylece yalnız sonu farklı iki uzun dal adı birbirine karışmaz.

### Çalışma kopyasının temizlenmesi

Her işten önce çalışma kopyası gönderdiğiniz hale getirilir ve izlenmeyen dosyalar `git clean` ile silinir. Git'in yok saydığı dosyalar ve iç içe depolar kalır.

- Windows'ta Git bazı adları silemez, örneğin `aux.txt` ya da sonu noktayla biten bir ad. Araç bu dosyaları o zaman uzun yollarıyla, bağlantıların içine girmeden siler ve bir satır yazar.
- `name.` gibi bir adı silmek, izlenen `name` dosyasını da silebilir. Araç her temizlikten sonra eksik izlenen dosya var mı diye bakar ve eksikleri geri koyar.
- Bir dosya silinemiyorsa (örneğin başka bir programda açıksa) ya da izlenen bir dosya geri konamıyorsa komut çalışmaz (çıkış kodu 125).
- `--stdin` verildiğinde girdi, çalışma kopyasında o işe özgü adlı bir dosyaya yazılır. Var olan bir dosyanın üstüne yazılmaz.
- Çalışma kopyasına öncekinden farklı paketler gerekiyorsa `node_modules` klasörü silinir ve paketler yeniden kurulur ya da bağlanır.
- Yarıda kalan bir işten kalan Git kilit dosyaları ana kopyadan ve çalışma kopyasından silinir. Çalışan bir Git'e ait olabilecek kilitler kalır.
- Yarıda kalan işlerden kalan aktarım dosyaları, geçici betikler, komut ve çıktı dosyaları, 24 saat sonra gelen bir iş tarafından silinir. İş kaydı en yeni 500 komutun çıktısını, en çok 200 MB olarak saklar ve gerisini siler.
- Bu dosyalarda yalnızca aracın ürettiği biçimdeki adlar silinir. `<remoteFolder>-work` ya da `runthere-log` içinde tuttuğunuz başka dosya ve klasörlere dokunulmaz.

Uzak bilgisayarda `%USERPROFILE%` altında şunlar kalır:

| Yol | İçerik |
|---|---|
| `<remoteFolder>` | Git geçmişiyle birlikte ana kopya |
| `<remoteFolder>.lock`, `<remoteFolder>.install` | Ana kopyanın kilit dosyası ve kurulum durumu |
| `<remoteFolder>-work\slot-<bilgisayar>-<n>` | Çalışma kopyaları ve yanlarındaki küçük durum dosyaları |
| `runthere-log` | İş kaydı ve saklanan çıktılar |

Yarıda kalan bir iş ayrıca `<remoteFolder>.proof`, `<remoteFolder>.<iş kimliği>.leftover` dosyalarını, adı `runthere-run-` ile başlayan dosyaları ve adı `runthere-` ile başlayıp `.bundle` ya da `.package` ile biten dosyaları bırakabilir.

### Özel depolar

Uzak bilgisayarın `origin` için okuma izni yoksa araç yine çalışır, çünkü eksik commit'lerin tamamı sizin bilgisayarınızdan gönderilir. Kendisi çeksin istiyorsanız uzak bilgisayara salt okunur bir deploy key verin ve HTTPS adresini orada bir SSH takma adına yönlendirin. Örnekteki `github-readonly`, uzak bilgisayarın SSH ayarındaki bir takma addır.

```sh
git config --global url.git@github-readonly:owner/app.git.insteadOf https://github.com/owner/app.git
```

## Güvenlik

**`runthere` aracını yalnızca güvendiğiniz depolar, bilgisayarlar ve ağlarla, yalnızca kendi yerel ağınızda kullanın.** Uzak bilgisayarın SSH portunu internete açmayın.

- **Yalıtım yok.** Komutlar uzaktaki SSH hesabının yetkileriyle çalışır. `runthere.json` içindeki `install` ve `prepare` komutları da buna dahildir. Kendi yazmadığınız bir depoda aracı kullanmadan önce bu dosyayı okuyun.
- **Gönderilenler.** Git'in yok saydığı yeni dosyalar gönderilmez. Şunlar gönderilir:
  - Git geçmişi ve commit edilmemiş değişiklikler
  - Git'in yok saymadığı yeni dosyalar
  - Komut ve `--stdin` verildiyse girdi
  - Dal adı ve gönderen bilgisayarın adı
  - Ayarlardaki `env` değerleri
  - Kullanıcı adı ve parola çıkarılmış `origin` adresi
- **Gizli dosya denetimi.** Adı `.env`, `*.pem`, `*.key`, `id_rsa` ya da `credentials.json` gibi olan yeni dosyalar gönderimi durdurur. Yalnızca adlara bakılır, içerik okunmaz. Git'in zaten izlediği dosyalar gönderimi durdurmaz. Gönderilecek commit'lerde adı gizli dosyaya benzeyen bir dosya varsa yalnızca uyarı verilir.
- **Uzakta kalanlar.** Kod, geçmiş, kayıtlar ve çıktılar uzak bilgisayarda kalır. Bilinen gizli bilgi kalıpları kayıtta ve saklanan çıktıda maskelenir. Maskeleme bir şeyi kaçırabilir. Komutlara ve çıktılara gizli bilgi koymayın.
- **Geçici dosyalardaki değerler.** Komut, `env` değerleri ve `--stdin` girdisi geçici bir betikle gider. Komut ve `env` değerleri bu betikte açık metindir. Girdi Base64 ile yazılır, bu şifreleme değildir. Betik başlayınca kendini siler. Aktarım bundan önce kesilirse betik, 24 saat sonra gelen bir iş onu silene kadar uzak bilgisayarda `%USERPROFILE%` altında kalabilir. Araç yükleme sırasında zorla kapatılırsa bir kopya sizin bilgisayarınızın geçici klasöründe kalabilir ve araç bu kopyayı sonradan silmez. `env` içine gizli bilgi koymayın.
- **Adres araması.** Bu yalnızca SSH ayarınızdaki `HostName` bir bilgisayar adıysa geçerlidir. O ada ulaşılamıyorsa ya da adı farklı bir bilgisayar cevap veriyorsa araç yerel ağda açık SSH portlarını tarayabilir. Doğru bilgisayarı bulmak için takma adınızla giriş dener. Bunu istemiyorsanız `HostName` olarak IP adresi yazın ya da `RUNTHERE_ADDRESS` değerini `-` yapın. Bulunan adres `~/.runthere/address.json` dosyasında saklanır.

## Sınırlar

- Uzaktaki komutlar `cmd.exe` ile çalışır. Başka bir kabuk isteyen komut onu kendisi başlatmalıdır.
- Varsayılan ayarlar npm kullanan bir Node.js projesine göredir.
- Çalışma kopyaları yeniden kullanılır. Önceki işlerden kalan, Git'in yok saydığı dosyalar ve önbellekler hala orada olabilir.
- Alt modüllerin ve iç içe depoların içeriği gönderilmez.
- `skip-worktree` ya da `assume-unchanged` işaretli dosyalardaki yerel değişiklikler gönderilmez.
- Çok uzun komut satırları reddedilir. Uzun listeler için `--stdin` ya da bir dosya kullanın.
- Komut parametresi satır sonu içeremez.

## Testler

Aracın kendisi paket istemez. Testler için Jest, ts-jest ve TypeScript gerekir, bunlar yalnızca bu depoya kurulur.

```sh
npm install
npm test
```

Uzak betiği çalıştıran testlerin çoğu Windows ister. Bazı testler birkaç saniyelik ya da daha kısa süre sınırı kullanır ve meşgul bir bilgisayarda düşebilir. Bu durumda testleri yeniden çalıştırın.

## Denenen ve denenmeyen ortamlar

Denenen:

- Otomatik testler Node.js 20 ve Windows PowerShell 5.1 bulunan tek bir Windows 10 bilgisayarda çalıştırıldı. Testler `ssh` yerine bir taklit kullanır. Son çalıştırmada 525 test geçti, 3 test atlandı. Atlananların ikisi `--dry-run` çalışırken onu sinyalle durdurur ve Windows'ta koşmaz. Üçüncüsü yönetici yetkisi olmayan bir oturum ister.
- Paket gerektirmeyen küçük bir projeyle, Node.js 20 bulunan iki Windows 10 bilgisayar arasında deneme yapıldı. Denenenler: `--doctor`, `--check`, `--dry-run`, ilk kurulum, commit edilmemiş değişiklikler, çıkış kodları, `--sequence`, `--collect`, `--stdin`, `--timeout`, gizli dosya denetimi, `--history` ve `--show-output`.

Denenmeyen:

- Gerçek bir uzak bilgisayarla: paket kurulumu, `origin`'den çekme, aynı anda iki çalıştırma, Ctrl+C ile iptal ve bağlantı kopması
- Bu dosyadaki elle kurulum komutları (bu halleriyle hiçbir bilgisayarda çalıştırılmadı) ve kaldırma adımları
- Windows 10 ya da 11'de `setup-remote.ps1` ile ilk kurulum ve iki ayrı makine arasında güvenlik duvarı kuralı. Neyin denendiği [Hızlı başlangıç](#hızlı-başlangıç) bölümünde. Betiğin otomatik testleri sistem yerine bir taklit kullanır.
- Gönderen bilgisayar olarak Linux ya da macOS
- 20 dışındaki Node.js sürümleri
- Windows 11 ve Windows Server
- Uzak bilgisayarın oturum kabuğu olarak PowerShell 7
- Çalışan bir kodlama ajanında `--hook`
- SSH agent'a yüklenmiş anahtar ve özel depolar için deploy key kurulumu

## Sorun giderme

**Kurulum çalışmıyor ve neden belli değil.** `--doctor` çalıştırın ve `what to do:` satırlarını izleyin.

**"no connection" (çıkış kodu 255).** Uzak bilgisayarın açık olduğunu ve `ssh runthere` komutunun bir şey sormadan bağlandığını kontrol edin. Başka bir takma ad kullanıyorsanız `RUNTHERE_HOST` değerine bakın.

**"the ssh login shell of the remote machine is not PowerShell".** `DefaultShell` değerini [Elle kurulum](#elle-kurulum) bölümündeki gibi ayarlayın.

**Dosya adı yüzünden "TRANSFER BLOCKED".** Dosya gerçekten gizliyse `.gitignore` dosyasına ekleyin. Zararsızsa bir kez için `--allow-secret`, kalıcı olarak `allowSecrets` kullanın. Desenin başındaki `/` depo kökü demektir. Git Bash'te onun yerine `./` yazın.

**Paket boyutu yüzünden "TRANSFER BLOCKED".** Paket `sendLimitMb` değerinden büyük. İleti en büyük dosyaları sıralar. Gönderilmesi gerekmeyen dosyaları `.gitignore` dosyasına ekleyin ya da sınırı yükseltin.

**Uzaktaki klasör için "does not belong to this tool".** Projenizin adını taşıyan bir klasör orada zaten var. `remoteFolder` ile başka bir ad verin. Yarıda kalan bir ilk kurulum da böyle bir klasör bırakabilir. O durumda gerekenleri saklayıp klasörü uzak bilgisayarda silin. `--check` bu klasörü "FOREIGN" diye gösterir.

**"all 4 work copies of this computer busy, waiting ...".** Bilgisayarınızdan gönderilen başka işler sürüyor. İş en çok 30 dakika bekler, sonra 125 çıkış koduyla biter.

**"untracked files could not be removed from the work copy" (çıkış kodu 125).** Bir dosya başka bir programda açık ya da izin eksik. İleti dosyaların adını yazar. Programı kapatıp yeniden çalıştırın.

**"RESULT UNKNOWN" (çıkış kodu 122).** `--history` ve `--show-output <iş numarası>` ile bakın. İş yine de tamamlanmış olabilir.

**Sonuç dosyaları gelmiyor.** Yollar depo köküne göredir ve yalnızca iş sırasında yazılan dosyalar alınır. Bağlantılar ve `.git` atlanır.

**Disk alanı az.** `--check`, C sürücüsünde 100 GB'tan az boş yer kalınca uyarır. Yeri çalışma kopyaları ve Windows arama hizmetinin (WSearch) dizini kaplıyor olabilir. Bu hizmet çalışıyorsa `--check` onu kapatan komutları da gösterir. O komutlar Windows arama dizinini bütün bilgisayar için kapatır. Bir çalışma kopyasını silmeden önce süren iş olmadığından emin olun ve `cmd.exe` içinde `rmdir node_modules` ile `node_modules` bağlantısını kaldırın. Bazı silme komutları bağlantıyı izler ve ana kopyanın paketlerini silebilir.

## Kaldırma

Süren iş olmadığından emin olun. Açılı ayraç içindeki adlar [Nasıl çalışır](#nasıl-çalışır) bölümünde açıklanıyor.

- Uzak bilgisayarda `%USERPROFILE%` altındaki `<remoteFolder>`, `<remoteFolder>-work` ve `runthere-log` klasörlerini, `<remoteFolder>.lock` ve `<remoteFolder>.install` dosyalarını silin. O bölümde adı geçen, yarıda kalan işlerden kalmış dosyalar varsa onları da silin. Anahtarınızın satırını `authorized_keys` ya da `administrators_authorized_keys` dosyasından çıkarın.
- Gönderen bilgisayarda `~/.runthere` ve `~/runthere-results` klasörlerini, `~/.ssh/config` içindeki `Host runthere` bloğunu ve anahtar dosyalarını silin. `~/runthere-results` geri getirdiğiniz dosyaları içerir.
- OpenSSH sunucusu, güvenlik duvarı kuralı ve oturum kabuğu ayarı yerinde kalır. Bunları yalnızca başka kullanan yoksa kaldırın.

## Lisans

MIT. Ayrıntı için [LICENSE](LICENSE) dosyasına bakın.
