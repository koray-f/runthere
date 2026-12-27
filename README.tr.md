# runthere

[English](README.md)

Testler, tip denetimi ya da derleme kendi bilgisayarınızı uzun süre meşgul ederken aynı yerel ağdaki ikinci bir Windows bilgisayar boşta durabilir. `runthere`, Git deponuzu henüz commit etmediğiniz değişikliklerle birlikte o bilgisayara gönderip komutunuzu orada çalıştırır. Çıktıyı ve çıkış kodunu kendi terminalinizde görürsünüz.

Öteki bilgisayarda çalışan bir komutun gerçek çıktısı (yalnızca adlar ve yollar değiştirildi):

```
> node ../runthere/runthere.cjs node -v
runthere: 83192710 is already on the remote machine, nothing to transfer
runthere: work copy slot-my-laptop-1
runthere: my-laptop-main @ 83192710 > node -v  [run 20261227-163303-ce58]
v26.15.1
runthere: total 8.4 s (until ssh returned; stages: node ../runthere/runthere.cjs --history)
```

Ağınızda ikinci bir Windows bilgisayar varsa ve test ya da derleme uzun sürüyorsa **araç işinize yarar**. Değişikliklerinizi commit etmeden önce denemek için de kullanabilirsiniz.

**Şu durumlarda ise işinize yaramaz**

- Komut birkaç saniyede bitiyorsa. Denememizde yalnızca gönderip başlatmak 7-12 saniye sürdü.
- Komutun kendi bilgisayarınızdaki dosyaları değiştirmesi gerekiyorsa. Uzak bilgisayardaki değişiklikler orada kalır, yalnızca istediğiniz sonuç dosyaları geri gelir.
- Komut etkileşimli bir terminal gerektiriyorsa.
- Uzak bilgisayarda Linux ya da macOS varsa ya da ona yalnızca internet üzerinden erişebiliyorsanız.

**Araç henüz erken bir sürümde** ve bağımlılığı olmayan tek bir Node.js dosyasından oluşuyor. Windows 10'dan hem Windows 10'a hem Windows 11'e iş göndermeyi denedik. Windows 10 ya da 11'de sıfırdan ilk kurulumu denemedik. Bkz. [Neler denendi](#neler-denendi-neler-denenmedi).

## Hızlı başlangıç

Siz **gönderen bilgisayarda** çalışırsınız, komutu **uzak bilgisayar** çalıştırır. İkisi de güvendiğiniz aynı yerel ağda olmalı. Kurulum betiği şu araçları kurmaz, önce bunları kendiniz kurun.

- Gönderen bilgisayara [Node.js](https://nodejs.org) 18 veya üzerini, [Git](https://git-scm.com)'i ve OpenSSH istemcisini kurun. `ssh -V` ile istemcinin kurulu olup olmadığına bakabilirsiniz.
- Windows kullanan uzak bilgisayara Git'i ve projenizin gerektirdiği araçları kurun. Varsayılan ayarlarla Node.js ve npm gerekir.

### 1. Uzak bilgisayarı hazırlayın

Uzak bilgisayarda PowerShell'i açıp betiği indirin ve okuyun. `-WhatIf` ile çalıştırdığınızda betik hiçbir şeyi değiştirmeden planını gösterir.

```powershell
cd $HOME
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Şimdi PowerShell'i yönetici olarak açıp aynı klasörde betiği çalıştırın. Betik planı yeniden gösterir ve bir şey değiştirmeden önce onayınızı ister.

```powershell
cd C:\Users\<hesap>
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

Betik yalnızca eksik olanı değiştirir:

- OpenSSH sunucusunu kurup başlatır ve bilgisayar her açıldığında sunucunun otomatik başlamasını sağlar.
- Güvenlik duvarında SSH portunu (22) yalnızca yerel alt ağa açar. Windows ağınızı ortak (Public) olarak işaretlediyse kural o ağda da geçerli olur ve betik sizi uyarır.
- Oturum kabuğunu, yani SSH ile giriş yaptığınızda açılan programı Windows PowerShell olarak ayarlar. **Bu ayar o bilgisayardaki bütün SSH girişlerini etkiler.**

Betik SSH'ye parolayla girişi kapatmaz. Sonunda gösterdiği komutu ve parmak izini 2. adım için saklayın. Bir değişiklik yaptıysa geri alma komutlarını da gösterir. [Ayrıntılar](docs/setup.tr.md#setup-remoteps1-ne-yapar)

### 2. Kendi bilgisayarınızı bağlayın

**Uzak bilgisayardaki hesap yöneticiyse bu adımda oluşan anahtarla oradaki bütün yönetici hesaplarına giriş yapılabilir.** Erişimi sınırlamak istiyorsanız standart hesap kullanın.

Gönderen bilgisayarda PowerShell'i proje klasörünüzün bir üst klasöründe açın ki `runthere` klasörü projenizin yanında oluşsun. Son satırda betiğin gösterdiği komutu kullanın.

```powershell
git clone https://github.com/koray-f/runthere.git
cd runthere
node runthere.cjs --setup <hesap>@<adres>
```

Son komut planı gösterip onayınızı ister. Onay verdiğinizde araç kendine bir SSH anahtarı oluşturur, açık anahtarı uzak bilgisayara kopyalar ve SSH ayarlarınıza `runthere` takma adını ekler. İlk bağlantıda yalnızca parmak izi 1. adımdakiyle aynıysa devam edin. `ssh` uzak hesabın parolasını sorar, yazarken ekranda hiçbir şey görünmez.

`runthere` parola sorusuna yanıt veremediği için anahtarın parolası yoktur. `~/.ssh/runthere_ed25519` dosyasını ele geçiren biri uzak bilgisayara girebilir.

Hesabın parolası yoksa [Parolasız hesap](docs/setup.tr.md#parolasız-hesap) bölümüne bakın.

### 3. Bir komut çalıştırın

Projeniz en az bir commit içeren bir Git deposu olmalı. Paketler varsayılan olarak `npm ci` ile kurulur, bunun için `package-lock.json` gerekir.

- Paket gerekmiyorsa önce projenin kök klasöründe içeriği `{ "runthere": { "install": [] } }` olan bir `runthere.json` dosyası oluşturun.
- Paket gerekiyorsa ve `package-lock.json` yoksa önce `install` ve `dependencyFiles` alanlarını [Ayarlar](docs/reference.tr.md#ayarlar) bölümünde anlatıldığı gibi ayarlayın.

PowerShell'de ya da `cmd`'de proje klasörünüze geçin. İlk komut hiçbir şey göndermeden nelerin gönderileceğini gösterir. İkincisi işi uzak bilgisayarda başlatır.

```sh
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node -v
```

İlk işte araç Git geçmişinin tamamını gönderip paketleri kurar. Sonraki işlerde yalnızca yeni olanları gönderir. Git geçmişindeki gizli bilgiler de gönderilir, bkz. [Güvenlik](#güvenlik). Artık `npx tsc --noEmit` ya da `npm test` gibi kendi komutlarınızı çalıştırabilirsiniz.

Sorun çıkarsa `node ../runthere/runthere.cjs --doctor` komutunu çalıştırıp `what to do:` ile başlayan satırlardaki önerileri uygulayın.

## Günlük komutlar

Seçenekleri komuttan önce yazın.

| Ne istiyorsunuz | Komut |
|---|---|
| Bir kez gönderip birkaç denetim çalıştırmak | `node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run"` |
| Sonuç dosyalarını geri almak | `node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage` |
| Süreyi dakika cinsinden sınırlamak | `node ../runthere/runthere.cjs --timeout 20 npm run build` |
| Son işleri görmek | `node ../runthere/runthere.cjs --history` |
| Bir işin çıktısını yeniden okumak | `node ../runthere/runthere.cjs --show-output <iş numarası>` |
| İptal etmek | Ctrl+C'ye basınca iş uzak bilgisayarda da durur. O anda ona ulaşılamıyorsa 5 dakika sonra durur. |

Tüm seçenekler, çıkış kodları ve ayarlar [başvuru belgesinde](docs/reference.tr.md).

## Güvenlik

**`runthere` aracını yalnızca güvendiğiniz depolarla, bilgisayarlarla ve ağlarla kullanın. Yalnızca kendi yerel ağınızda çalıştırın.** Uzak bilgisayarın SSH portunu internete açmayın.

- **Komutlar yalıtılmış bir ortamda çalışmaz.** Uzak bilgisayardaki SSH hesabının yetkileriyle çalışırlar. Projenin testleri, paket betikleri ve `runthere.json` içindeki `install` ve `prepare` komutları da aynı yetkilere sahiptir. Depoyu siz yazmadıysanız aracı orada kullanmadan önce bunları okuyun.
- **Gönderilen dosyalar ve bilgiler.** Araç, Git'in yok saydığı yeni dosyaları atlar ve şunları gönderir.
  - Git geçmişi ve henüz commit etmediğiniz değişiklikler
  - Git'in yok saymadığı yeni dosyalar
  - Komut ve `--stdin` kullandıysanız komutun girdisi
  - Dalın adı ve gönderen bilgisayarın adı
  - Ayarlardaki `env` değerleri
  - Kullanıcı adı ve parolası çıkarılmış `origin` adresi
- **Gizli dosya denetimi.** Araç yeni dosyalar arasında `.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json` ve benzeri adlar görürse gönderimi durdurur. Yalnızca adlara bakar, dosyaların içeriğini okumaz. Git'in zaten izlediği dosyalar gönderimi engellemez. Gönderilecek commit'lerde bir dosyanın adı gizli bilgi içerdiğini düşündürüyorsa araç yalnızca uyarı verir.
- **Uzak bilgisayarda kalanlar.** Kod, Git geçmişi, kayıtlar ve çıktılar orada kalır. Araç iş kaydında ve saklanan çıktılarda bilinen kalıplara uyan gizli bilgileri maskeler. Bazılarını gözden kaçırabileceği için komutlara ve çıktılara gizli bilgi koymayın.
- **Geçici dosyalar.** Araç, komutu, `env` değerlerini ve `--stdin` girdisini geçici bir betikle gönderir. Betikte komut ve `env` değerleri açık metin olarak yer alırken girdi Base64 ile kodlanır. Base64 veriyi şifrelemez. Betik başlar başlamaz kendini siler ama aktarım daha önce kesilirse uzak bilgisayarda `%USERPROFILE%` altında kalabilir. Bu durumda betik, 24 saat geçtikten sonra çalıştırılan bir işte silinir. Yükleme sırasında araç zorla kapatılırsa kendi bilgisayarınızın geçici dosya klasöründe de bir kopya kalabilir ve araç bu kopyayı sonradan silmez. `env` içine gizli bilgi koymayın.
- **Adres araması.** Yalnızca SSH ayarlarınızdaki `HostName` bir bilgisayar adıysa devreye girer. Bu adla bağlantı kurulamazsa ya da adı farklı bir bilgisayar yanıt verirse araç doğru bilgisayarı bulmak için yerel ağdaki açık SSH portlarını tarayabilir ve takma adınızla giriş yapmayı deneyebilir. Bunu istemiyorsanız `HostName` alanına bir IP adresi yazın ya da `RUNTHERE_ADDRESS` değerini `-` yapın. Araç bulduğu adresi `~/.runthere/address.json` dosyasında saklar.

## Neler denendi, neler denenmedi

| Denenen | Nerede |
|---|---|
| Gerçek işler: commit edilmemiş değişiklikler, çıkış kodları, paketler, aynı anda iki iş, Ctrl+C, bağlantının kopması (`ssh` kapatılarak) | Bu sürümle Windows 10'dan Windows 11'e, daha önceki sürümlerle Windows 10'dan Windows 10'a |
| `--setup` (parolayı bir kişi elle yazdı) | Windows 10'dan Windows 10'a, 0.2.0'ın daha önceki bir haliyle |
| `setup-remote.ps1` ile sıfırdan ilk kurulum | GitHub'daki geçici Windows Server 2022 bilgisayarında, her değişiklikte |

**Denenmeyenler:** Windows 10 ya da 11'de `setup-remote.ps1` ile sıfırdan ilk kurulum (betik orada yalnızca planını gösterdi ya da değiştirecek bir şey bulmadı), iki ayrı bilgisayar arasında güvenlik duvarı kuralı, geri alma komutları (gerçek bir sistemde), gönderen bilgisayarda Windows 11, gönderen bilgisayarda Linux ya da macOS.

Sürümler, ayrıntılar ve tam liste [Neler denendi](docs/tested.tr.md) sayfasında.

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
