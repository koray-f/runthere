# runthere

[English](README.md)

`runthere`, verdiğiniz komutu yerel ağınızdaki ikinci bir Windows bilgisayarda çalıştırır: testleriniz, tip denetimi, derleme. Git deponuzu o anki haliyle gönderir, commit etmediğiniz değişiklikler de buna dahildir. Çıktıyı ve çıkış kodunu kendi terminalinizde görürsünüz.

Aşağıdaki gerçek bir çalıştırmadır, yalnızca adlar ve yollar değiştirildi. Komut öteki bilgisayarda çalıştı:

```
> node ../runthere/runthere.cjs node -v
runthere: 83192710 is already on the remote machine, nothing to transfer
runthere: work copy slot-my-laptop-1
runthere: my-laptop-main @ 83192710 > node -v  [run 20261227-163303-ce58]
v26.15.1
runthere: total 8.4 s (until ssh returned; stages: node ../runthere/runthere.cjs --history)
```

**İşinize yarar:** aynı ağda ikinci bir Windows bilgisayarınız var ve testleriniz ya da derlemeleriniz uzun sürüyor. Değişikliklerinizi commit etmeden önce denemek istediğinizde de kullanabilirsiniz.

**İşinize yaramaz:**

- komut birkaç saniyede bitiyorsa: denememizde yalnızca gönderme ve başlatma 7-12 saniye sürdü
- komutun kendi bilgisayarınızdaki dosyaları değiştirmesi gerekiyorsa: öteki bilgisayarda yapılan değişiklikler orada kalır, yalnızca istediğiniz sonuç dosyaları geri gelir
- komut etkileşimli bir terminal istiyorsa
- öteki bilgisayarda Linux ya da macOS varsa ya da ona yalnızca internet üzerinden ulaşılıyorsa

**Durum:** erken sürüm. Araç, bağımlılığı olmayan tek bir Node.js dosyasıdır. Windows 10 bir bilgisayardan Windows 10 ve Windows 11 bilgisayarlara iş gönderilerek denendi. Windows 10 ya da 11'de sıfırdan ilk kurulum denenmedi. Ayrıntılar: [Neler denendi](#neler-denendi-neler-denenmedi).

## Hızlı başlangıç

Üzerinde çalıştığınız bilgisayar **gönderen bilgisayardır**. Komutu **uzak bilgisayar** çalıştırır. İkisi de güvendiğiniz aynı yerel ağda olmalı. Önce şunları kurun, kurulum betiği bunu yapmaz:

- Gönderen bilgisayar: [Node.js](https://nodejs.org) 18 veya üzeri, [Git](https://git-scm.com) ve OpenSSH istemcisi. İstemcinin kurulu olup olmadığını `ssh -V` gösterir.
- Uzak bilgisayar: Windows, Git ve projenizin gerektirdiği araçlar. Varsayılan ayarlarda bunlar Node.js ve npm'dir.

### 1. Uzak bilgisayarı hazırlayın

Uzak bilgisayarda PowerShell'i açın. Betiği indirip okuyun, sonra `-WhatIf` ile ne yapacağını görün. Bu seçenekle hiçbir şeyi değiştirmez.

```powershell
cd $HOME
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Ardından PowerShell'i yönetici olarak açın, aynı klasöre geçin ve betiği çalıştırın. Planı yeniden gösterir ve herhangi bir değişiklik yapmadan önce onayınızı ister.

```powershell
cd C:\Users\<hesap>
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

Betik yalnızca eksik olanı değiştirir:

- OpenSSH sunucusunu kurar ve başlatır. Sunucu, bilgisayar her açıldığında kendiliğinden başlar.
- Güvenlik duvarında SSH'yi (22 numaralı port) yalnızca yerel alt ağa açar. Windows ağınızı ortak (Public) olarak işaretlediyse bu orada da geçerli olur ve betik sizi uyarır.
- SSH ile girildiğinde açılan programı (oturum kabuğunu) Windows PowerShell yapar. **Bu ayar o bilgisayardaki bütün SSH girişlerini etkiler.**

SSH'ye parolayla girişi kapatmaz. Sonunda 2. adımda kullanacağınız komutu ve bir parmak izini gösterir, ikisini de saklayın. Bir şey değiştirdiyse geri alma komutlarını da gösterir. [Ayrıntılar](docs/setup.tr.md#setup-remoteps1-ne-yapar)

### 2. Kendi bilgisayarınızı bağlayın

**Uzak bilgisayardaki hesap yöneticiyse, bu adımda oluşan anahtarla oradaki bütün yönetici hesaplarına giriş yapılabilir.** Erişimi sınırlamak istiyorsanız standart hesap kullanın.

Gönderen bilgisayarda, proje klasörünüzün bulunduğu üst klasörde PowerShell'i açın, böylece `runthere` projenizin yanına iner. Son satır, betiğin gösterdiği komuttur.

```powershell
git clone https://github.com/koray-f/runthere.git
cd runthere
node runthere.cjs --setup <hesap>@<adres>
```

Komut önce planı gösterir ve onayınızı ister. Ardından kendine ait bir SSH anahtarı oluşturur, anahtarın açık kısmını uzak bilgisayara koyar ve SSH ayarlarınıza `runthere` adını (takma ad) ekler. İlk bağlantıda yalnızca parmak izi 1. adımdakiyle aynıysa devam edin. `ssh` uzak hesabın parolasını sorar, yazarken ekranda hiçbir şey görünmez.

Anahtarın parolası yoktur, çünkü `runthere` soru yanıtlayamaz. `~/.ssh/runthere_ed25519` dosyasını ele geçiren biri uzak bilgisayara girebilir.

Hesabın parolası yok mu? [Parolasız hesap](docs/setup.tr.md#parolasız-hesap) bölümüne bakın.

### 3. Bir komut çalıştırın

Projeniz en az bir commit içeren bir Git deposu olmalı. Varsayılan olarak paketler `npm ci` ile kurulur, bunun için `package-lock.json` gerekir.

- Projeniz paket gerektirmiyorsa önce proje kökünde, içinde `{ "runthere": { "install": [] } }` yazan bir `runthere.json` dosyası oluşturun.
- Paket gerektiriyor ama `package-lock.json` yoksa önce `install` ve `dependencyFiles` alanlarını ayarlayın, bkz. [Ayarlar](docs/reference.tr.md#ayarlar).

PowerShell'de ya da `cmd`'de proje klasörünüze geçin. İlk komut nelerin gönderileceğini gösterir ama göndermez. İkincisi gerçekten çalıştırır.

```sh
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node -v
```

İlk iş Git geçmişinin tamamını gönderir ve paketleri kurar. Sonraki işlerde yalnızca yeni olan gönderilir. Git geçmişinde duran gizli bilgiler de gönderilir, bkz. [Güvenlik](#güvenlik). Artık kendi komutunuzu yazabilirsiniz, örneğin `npx tsc --noEmit` ya da `npm test`.

Bir şey çalışmazsa `node ../runthere/runthere.cjs --doctor` komutunu çalıştırın ve `what to do:` ile başlayan satırları izleyin.

## Günlük komutlar

Seçenekleri komuttan önce yazın.

| Ne istiyorsunuz | Komut |
|---|---|
| Bir kez gönderip birkaç denetim çalıştırmak | `node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run"` |
| Sonuç dosyalarını geri almak | `node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage` |
| Dakika olarak süre sınırı koymak | `node ../runthere/runthere.cjs --timeout 20 npm run build` |
| Son işleri görmek | `node ../runthere/runthere.cjs --history` |
| Bir işin çıktısını yeniden okumak | `node ../runthere/runthere.cjs --show-output <iş numarası>` |
| İptal etmek | Ctrl+C. İş uzak bilgisayarda da durur, o sırada ona ulaşılamıyorsa 5 dakika sonra durur. |

Bütün seçenekler, çıkış kodları ve ayarlar [başvuru belgesinde](docs/reference.tr.md).

## Güvenlik

**`runthere` aracını yalnızca güvendiğiniz depolarla, bilgisayarlarla ve ağlarla kullanın. Onu yalnızca kendi yerel ağınızda çalıştırın.** Uzak bilgisayarın SSH portunu internete açmayın.

- **Komutlar yalıtılmış bir ortamda çalışmaz.** Komutlar uzak bilgisayardaki SSH hesabının yetkilerini kullanır. Projenin testleri, paket betikleri ve `runthere.json` dosyasındaki `install` ve `prepare` komutları da aynı yetkilerle çalışır. Depoyu siz yazmadıysanız aracı orada kullanmadan önce bunları okuyun.
- **Neler gönderilir?** Git'in yok saydığı yeni dosyalar gönderilmez. Araç aşağıdaki bilgileri ve dosyaları gönderir.
  - Git geçmişi ve henüz commit etmediğiniz değişiklikler
  - Git'in yok saymadığı yeni dosyalar
  - Komut ve `--stdin` kullandıysanız komutun girdisi
  - Dalın adı ve gönderen bilgisayarın adı
  - Ayarlardaki `env` değerleri
  - Kullanıcı adı ve parolası çıkarılmış `origin` adresi
- **Gizli dosya denetimi nasıl yapılır?** Yeni dosyalar arasında `.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json` ve benzeri adlar varsa araç gönderimi durdurur. Bu denetimde yalnızca dosya adlarına bakılır, içerikler okunmaz. Git'in zaten izlediği dosyalar gönderimi engellemez. Gönderilecek commit'lerde adı gizli dosyaya benzeyen bir dosya varsa araç yalnızca uyarı verir.
- **Uzak bilgisayarda neler kalır?** Kod, Git geçmişi, kayıtlar ve çıktılar uzak bilgisayarda kalır. Araç, bilinen kalıplara uyan gizli bilgileri iş kaydında ve saklanan çıktılarda maskeler. Bazı gizli bilgiler gözden kaçabilir. Bu yüzden komutlara ve çıktılara gizli bilgi koymayın.
- **Geçici dosyalarda hangi bilgiler bulunur?** Komut, `env` değerleri ve `--stdin` girdisi geçici bir betikle gönderilir. Komut ve `env` değerleri bu betikte açık metin olarak yer alır. Girdi Base64 ile kodlanır. Base64 şifreleme sağlamaz. Betik çalışmaya başlar başlamaz kendini siler. Aktarım daha önce kesilirse betik uzak bilgisayarda `%USERPROFILE%` altında kalabilir. Aradan 24 saat geçtikten sonra çalıştırılan bir iş bu betiği siler. Araç yükleme sırasında zorla kapatılırsa kendi bilgisayarınızın geçici dosya klasöründe de bir kopya kalabilir. Araç bu kopyayı sonradan silmez. `env` içine gizli bilgi koymayın.
- **Adres araması nasıl yapılır?** Bu özellik yalnızca SSH ayarlarınızdaki `HostName` değeri bir bilgisayar adıysa geçerlidir. Bazen bu adla bağlantı kurulamaz ya da farklı ad taşıyan bir bilgisayar yanıt verir. Bu durumda araç doğru bilgisayarı bulmak için yerel ağdaki açık SSH portlarını tarayabilir ve takma adınızla giriş yapmayı deneyebilir. Bunu istemiyorsanız `HostName` alanına bir IP adresi yazın ya da `RUNTHERE_ADDRESS` değerini `-` yapın. Bulunan adres `~/.runthere/address.json` dosyasında saklanır.

## Neler denendi, neler denenmedi

| Denenen | Nerede |
|---|---|
| Gerçek işler: commit edilmemiş değişiklikler, çıkış kodları, paketler, aynı anda iki iş, Ctrl+C, bağlantının kopması (`ssh` kapatılarak) | Bu sürümle Windows 10'dan Windows 11'e, daha önceki sürümlerle Windows 10'dan Windows 10'a |
| `--setup` (parolayı bir kişi elle yazdı) | Windows 10'dan Windows 10'a, 0.2.0'ın daha önceki bir haliyle |
| `setup-remote.ps1` ile sıfırdan ilk kurulum | GitHub'daki geçici Windows Server 2022 bilgisayarında, her değişiklikte |

**Denenmeyenler:** Windows 10 ya da 11'de `setup-remote.ps1` ile sıfırdan ilk kurulum (betik orada yalnızca planını gösterdi ya da değiştirecek bir şey bulmadı), iki ayrı bilgisayar arasında güvenlik duvarı kuralı, geri alma komutları (gerçek bir sistemde), gönderen bilgisayarda Windows 11, gönderen bilgisayarda Linux ya da macOS.

Sürümler, ayrıntılar ve listenin tamamı: [Neler denendi](docs/tested.tr.md).

## Daha fazlası

| Konu | Nerede |
|---|---|
| Kurulumun ayrıntıları, elle kurulum, geri alma ve kaldırma | [docs/setup.tr.md](docs/setup.tr.md) |
| Seçenekler, çıkış kodları, ayarlar, nasıl çalıştığı, sınırlar | [docs/reference.tr.md](docs/reference.tr.md) |
| Özel depolar (iletilerdeki adı: "Private repositories") | [docs/reference.tr.md](docs/reference.tr.md#özel-depolar) |
| Sorun giderme (iletilerdeki adı: "Troubleshooting") | [docs/reference.tr.md](docs/reference.tr.md#sorun-giderme) |
| Denemeler ve testler | [docs/tested.tr.md](docs/tested.tr.md) |
| Değişiklikler (İngilizce) | [CHANGELOG.md](CHANGELOG.md) |

## Lisans

MIT. Bkz. [LICENSE](LICENSE).
