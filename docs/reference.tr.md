# Başvuru belgesi

[README](../README.tr.md) · [English](reference.md)

Örneklerde `runthere` klasörünün proje klasörünüzün yanında olduğu varsayılıyor.

## İlk çalıştırma

Varsayılan olarak paketler `npm ci` komutuyla kurulur. Bu komutun çalışması için `package-lock.json` dosyası gerekir. Projenizde bu dosya yoksa önce `runthere.json` dosyasındaki `install` ve `dependencyFiles` alanlarını ayarlayın. Projeniz paket gerektirmiyorsa `"install": []` yazın. Ayrıntılar için [Ayarlar](#ayarlar) bölümüne bakın.

Aşağıdaki komutları deponuzun içinde çalıştırın.

```sh
node ../runthere/runthere.cjs --doctor
node ../runthere/runthere.cjs --check
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node --version
```

`--check` çıktısı aşağıdakine benzer bir satırla başlar.

```
runthere: REMOTE-PC, free disk 210 GB, main copy C:\...\app : missing (created by the first run)
```

- `--check` bağlantıyı ve oturum kabuğunu dener. Ardından diskte ne kadar boş yer olduğunu ve projenin ana kopyasının bulunup bulunmadığını gösterir. Ana kopya, aracın uzak bilgisayarda tuttuğu Git klonudur. Ayrıca uzak bilgisayarın `origin` adresine ulaşıp ulaşamadığını ve önceki işlerden hangi süreçlerin kaldığını bildirir.

  Bu denetim sırasında projenizin komutları çalıştırılmaz. Araç, denetimi yapmak için uzak bilgisayara kendi kendini silen geçici bir betik yükler. İşlerde ve çalışma kopyalarında hiçbir değişiklik yapmaz.
- `--dry-run` bir sonraki gönderime hangi commit edilmemiş dosyaların ve hangi commit'lerin dahil olacağını gösterir. Paketin boyutunu da bildirir. Gizli dosya denetiminin ya da boyut sınırının gönderimi engelleyip engellemeyeceğini görebilirsiniz. Bu sırada dosya gönderilmez ve projenizin komutları çalıştırılmaz. Gönderim engellenecek olsa bile çıkış kodu 0 olur.
- İlk kez gerçek bir komut çalıştırdığınızda araç Git geçmişinin tamamını gönderir, ana kopyayı oluşturur ve paketleri kurar. Komutlar, ana kopyanın yanında oluşturulan ayrı çalışma kopyalarında çalışır. Sonraki çalıştırmalarda yalnızca uzak bilgisayarda bulunmayan commit'ler gönderilir.
- `node --version` çalıştıysa artık yerine kendi denetim komutunuzu yazabilirsiniz. Örneğin `npx tsc --noEmit` komutunu kullanabilirsiniz.

### Kurulum denetimi

`--doctor` uzak bilgisayara iş göndermek için her şeyin hazır olup olmadığını gösterir.

- Kendi bilgisayarınızda Node.js, Git, `ssh`, depo, ayarlar, SSH takma adı ve bağlantıyı denetler.
- Uzak bilgisayarda oturum kabuğunu, Windows PowerShell'i, Git'i, Node.js'i, boş disk alanını, iki bilgisayar arasındaki saat farkını, ana kopyayı ve `origin` erişimini denetler.

Çıktıyı ve çıkış kodlarını şöyle yorumlayabilirsiniz.

- Her denetimin sonucu ayrı bir satırda gösterilir. Satırın başında `OK`, `WARNING`, `ERROR` ya da `SKIPPED` yazar. Ardından denetimin kimliği ve açıklaması gelir. Bir alt satırda `what to do:` ile başlayan bir öneri bulunabilir. Çıktının son satırı `summary:` ile başlar.
- Denetimlerin kimlikleri sabittir. Her kimlik her çalıştırmada tam bir kez görünür.
- Çıkış kodu 0 ise hata yoktur ancak uyarılar olabilir.
- Çıkış kodu 125 ise bir hata oluşmuş ya da yanıt eksik gelmiştir. Bağlantı denemesi zaman aşımına uğradığında veya `ssh` başlatılamadığında da bu kod döner.
- Çıkış kodu 255 ise `ssh` bağlantı kuramadığını bildirmiştir.

Bu seçenek komut almaz ve depo dışında da çalışır.

İki bilgisayara da hiçbir şey yazmaz. Betik dosyası yüklemez, çalışma kopyalarını kilitlemez ve iş kaydına bir şey eklemez. Adres önbelleğini ve `known_hosts` dosyasını da değiştirmez.

Tanınmayan bir sunucu anahtarını kabul etmez. PowerShell ise oturum kabuğu olarak açılırken kendi dosyalarını saklayabilir.

Denetim sırasında hiçbir şey yazılmadığı için uzak bilgisayardaki yazma izni sınanmaz. Bu yüzden `remote.write` sonucu her zaman `SKIPPED` olur.

## Günlük kullanım

Seçenekleri komuttan önce yazın. İsterseniz seçeneklerle komutun arasına `--` koyabilirsiniz.

Tek bir komut çalıştırdığınızda komut, uzak bilgisayarda şu an bulunduğunuz klasöre karşılık gelen klasörde başlar.

```sh
node ../runthere/runthere.cjs npx vitest run
```

Dosyalarınızı bir kez gönderip birden fazla denetim çalıştırabilirsiniz. Her parametre ayrı bir `cmd.exe` komut satırıdır. Komutlardan biri başarısız olsa bile diğerleri çalışır. İlk başarısız komutun çıkış kodu döner.

```sh
node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run" "npx eslint ."
```

Sonuç dosyalarını kendi bilgisayarınıza geri alabilirsiniz. Komut başarısız olsa bile dosyalar `~/runthere-results/<proje>/<iş numarası>` klasörüne kopyalanır. Yalnızca o iş sırasında yazılan dosyalar alınır.

```sh
node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage
```

Komutun ne kadar süre çalışabileceğini dakika olarak belirleyebilirsiniz.

```sh
node ../runthere/runthere.cjs --timeout 20 npm run build
```

Bütün bilgisayarlardan gönderilen son işleri görebilir ve istediğiniz işin çıktısındaki son satırları okuyabilirsiniz. İş numarasını `--history` tablosunun son sütununda bulabilirsiniz.

```sh
node ../runthere/runthere.cjs --history --limit 10
node ../runthere/runthere.cjs --show-output <iş numarası>
```

İşi iptal etmek için Ctrl+C'ye bastığınızda uzak bilgisayardaki iş de durur. O sırada uzak bilgisayara ulaşılamıyorsa iş orada `--grace` süresi dolduğunda durur.

Tek komut ya da komut dizisinin tamamı bittiğinde arka planda çalışmaya devam eden süreçler kapatılır.

### Seçenekler

| Seçenek | Anlamı |
|---|---|
| `--doctor` | İş göndermek için her şeyin hazır olup olmadığını denetler. Hiçbir şeyi değiştirmez. |
| `--setup [<account>@<address>]` | Bu bilgisayarı uzak bilgisayara bağlamak için SSH anahtarını ve takma adını ayarlar, ardından kurulumu denetler. Planı gösterir ve bir şey yazmadan önce onayınızı ister. |
| `--yes` | `--setup` ile kullanıldığında planı size sormadan onaylar. |
| `--check` | Bağlantıyı ve uzak bilgisayarın durumunu denetler. |
| `--dry-run` | Nelerin gönderileceğini gösterir. |
| `--sequence` | Birden fazla komut satırını sırayla çalıştırır. `--stdin` ya da `--route` ile birlikte kullanılamaz. |
| `--collect <yol>` | Bir sonuç dosyasını ya da klasörünü geri getirir. Yolu depo kökünden başlayarak yazın. Bu seçeneği birden fazla kez kullanabilirsiniz. |
| `--stdin` | Standart girdiyi de uzak bilgisayara gönderir. Komut bunu kendi girdisi olarak okur. |
| `--timeout <dk>` | Her komutun en fazla kaç dakika çalışabileceğini belirler. |
| `--grace <sn>` | Bağlantı koptuktan sonra işin kaç saniye daha sürebileceğini belirler. |
| `--allow-secret <yol>` | Adı gizli dosyaya benzeyen yeni bir dosyanın yalnızca bu iş için gönderilmesine izin verir. Yol ya da desen verebilirsiniz. Bu seçeneği birden fazla kez kullanabilirsiniz. |
| `--name <ad>` | İş kaydında kullanılacak adı ve tercih edilecek çalışma kopyasını belirler. Varsayılan olarak dal adı kullanılır. Ad `..` içeremez ve `.lock` ile bitemez. |
| `--history` | Varsayılan olarak son 20 işi gösterir. `--limit <N>`, `--computer <ad>` ve `--raw` (JSON satırları) ile kullanılabilir. `--limit` verilmezse `--raw` bütün işleri gösterir. |
| `--show-output <iş numarası>` | Bir işin çıktısındaki son 200 satırı gösterir. |
| `--source <ad>` | İşin kaynağını kayda geçirir. `hook`, `pre-push`, `bridge` (aracı çağıran başka bir program) ya da `manual` değerini alır. |
| `--route` | Ayarlara göre komutu uzak bilgisayarda ya da kendi bilgisayarınızda çalıştırır. Ayrıntılar aşağıda açıklanıyor. |
| `--hook` | Kodlama ajanlarının komut çalıştırmadan önce kullandığı kancadır. Ayrıntılar aşağıda açıklanıyor. |
| `--link-deps` | Bağımlılık dosyaları aynıysa ana worktree'nin `node_modules` klasörünü bu worktree'ye bağlar. |
| `--help` | Kullanım bilgilerini gösterir. |

Bazı seçenekleri birlikte kullanamazsınız. `--doctor`, `--check`, `--history`, `--show-output`, `--hook` ve `--link-deps` komut almaz. Bu seçenekleri birbirleriyle ya da `--route`, `--dry-run`, `--sequence` seçenekleriyle birlikte kullanamazsınız. Bu kural açısından `--limit`, `--computer` ve `--raw` da `--history` sayılır.

Birlikte kullanılamayan seçenekler verirseniz araç 2 çıkış koduyla sonlanır ve iki bilgisayarda da hiçbir komut çalışmaz. `--route --dry-run` ve `--sequence --dry-run` ise geçerli kullanımlardır.

### Çıkış kodları

Komutunuzun çıkış kodu değişmeden size iletilir. `runthere` kendi işlemleri için aşağıdaki kodları kullanır.

| Kod | Anlamı |
|---|---|
| 1 | `--link-deps` bağlantıyı oluşturamadı. Ana worktree'de `node_modules` yok ya da bağımlılık dosyaları farklı. |
| 2 | Kullanım hatası var ya da ayarlar geçersiz. Birlikte kullanılamayan seçenekler de bu kapsama girer. |
| 121 | Süre sınırı aşıldığı için iş durduruldu. |
| 122 | İşin sonucu bilinmiyor. Bağlantı koptuğunda iş başlamıştı ya da başlamış olabilir. Yeniden çalıştırmadan önce `--history` ile kontrol edin. |
| 125 | Aktarım ya da hazırlık başarısız oldu, gizli dosya denetimi veya boyut sınırı gönderimi engelledi ya da `--doctor` bir hata buldu. |
| 130 | İş Ctrl+C ile iptal edildi. İlk saniyelerde, iş daha başlamadan basarsanız Windows `runthere` programını kendi koduyla (-1073741510) kapatabilir. Bu durumda uzak bilgisayarda hiçbir şey çalışmaz. |
| 255 | Bağlantı kurulamadı. |

Kendi komutunuz da bu kodlardan birini döndürebilir. Kodun nereden geldiğini anlamak için ekrandaki iletilere ve `--history` çıktısına bakabilirsiniz.

## Ayarlar

Aracı herhangi bir ayar yapmadan kullanabilirsiniz. Ayarları değiştirmek isterseniz `runthere.json` dosyasının `runthere` bölümüne yazın.

Araç bu dosyayı önce deponun kök klasöründe, ardından üst klasörlerde arar. `--route` ve `--hook` ise aramaya bulunduğunuz klasörden başlar.

Araç tanımadığı bir alanla karşılaşırsa hata verir. `--route` ve `--hook` kullanırken ayarlar geçersizse yalnızca bir ileti görürsünüz. Bu durumda `--route` komutu kendi bilgisayarınızda çalıştırır, `--hook` ise komutun çalışmasına izin verir.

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
| `remoteFolder` | origin adresindeki ad, yoksa depo klasörünün adı | Uzak bilgisayardaki ana kopyanın adını belirler. |
| `install` | `["npm ci --no-audit --no-fund --loglevel=error"]` | Paketleri kurmak için çalıştırılacak komutlardır. `[]` kullanırsanız paketler kurulmaz ve bağlanmaz. |
| `prepare` | `[]` | Her işten önce çalıştırılacak komutlardır. Bu komutların tekrar çalıştırılması sorun yaratmamalıdır. |
| `env` | `{}` | Uzak bilgisayarda çalışacak işin ortam değişkenlerini belirler. |
| `dependencyFiles` | `["package-lock.json"]` | Bu dosyalar ana kopyadakilerden farklıysa paketler çalışma kopyasına ayrıca kurulur. |
| `memoryMb` | `8192` | Node.js yığın belleği (heap) sınırını belirler. `env` içinde `NODE_OPTIONS` tanımlı değilse sınır bu değişken üzerinden ayarlanır. |
| `slots` | `4` | Her gönderen bilgisayar için yeniden kullanılabilecek çalışma kopyası sayısını belirler. En fazla 16 olabilir. |
| `fetchOrigin` | `true` | Uzak bilgisayarın push edilmiş commit'leri doğrudan `origin` adresinden çekmesini sağlar. |
| `timeoutMinutes` | `180` | Her komut için süre sınırını belirler. |
| `prepareTimeoutMinutes` | `30` | Her kurulum ya da hazırlık adımı için süre sınırını belirler. |
| `disconnectGraceSeconds` | `300` | Bağlantı koptuktan sonra işin ne kadar daha süreceğini belirler. `0` işi hemen durdurur. |
| `collect` | `[]` | Her işten sonra geri alınacak dosya ve klasörlerin yollarını belirtir. `--collect` kullanırsanız bu listenin yerini alır. |
| `collectLimitMb` | `200` | Geri alınacak dosyaların toplam boyutunu sınırlar. |
| `collectLimitFiles` | `5000` | En fazla kaç dosya geri alınabileceğini belirler. |
| `allowSecrets` | `[]` | Adları gizli dosyaya benzese de gönderilmesine izin verilen dosyaları belirtir. |
| `sendWarnMb` | `20` | Paket bu boyutu aşarsa araç uyarı verir. `0` uyarıyı kapatır. |
| `sendLimitMb` | `0` | Paket bu boyutu aşarsa araç gönderimi durdurur. `0` sınırı kaldırır. Bu sınır ilk kurulumu hiçbir zaman durdurmaz. |
| `cleanOnBranchChange` | `[".env", ".env.local"]` | Git'in yok saydığı dosyalardan hangilerinin çalışma kopyası başka bir dala geçtiğinde silineceğini belirler. |
| `remoteOnlyComputers` | `[]` | Kancanın ağır komutları reddedeceği bilgisayarları belirtir. |
| `strictComputers` | `[]` | `remoteOnlyComputers` listesindeki hangi bilgisayarlara daha katı kurallar uygulanacağını belirler. `--route` yalnızca bu bilgisayarlarda komutları uzağa gönderir. |
| `heavyPatterns` | `[]` | Kancanın başka hangi komutları ağır sayacağını düzenli ifadelerle belirtir. |

### Ortam değişkenleri

| Değişken | Anlamı |
|---|---|
| `RUNTHERE_HOST` | Uzak bilgisayarın SSH takma adını belirler. Varsayılan değer `runthere` olur. |
| `RUNTHERE_ADDRESS` | Uzak bilgisayarın sabit adresini belirtir. `-` adres aramasını kapatır. |
| `RUNTHERE_COMPUTER` | Gönderen bilgisayarın çalışma kopyalarında ve iş kaydında hangi adla görüneceğini belirler. |

### `--route` ve `--hook`

**Varsayılan ayarlarla bu iki seçeneğin hiçbiri uzak bilgisayara komut göndermez.** Başlangıçta `remoteOnlyComputers` ve `strictComputers` listeleri boştur. Bu durumda `--hook` bütün komutlara izin verir, `--route` ise komutu kendi bilgisayarınızda çalıştırır. Kendi bilgisayarınızda çalışan işlerde gizli dosya denetimi yapılmaz, süre sınırı uygulanmaz ve iş kaydı tutulmaz.

Bu özellikleri etkinleştirmek için gönderen bilgisayarın işletim sisteminde kayıtlı adını listelere ekleyin. `RUNTHERE_COMPUTER` burada kullanılan adı değiştirmez.

```json
{
  "runthere": {
    "remoteOnlyComputers": ["my-laptop"],
    "strictComputers": ["my-laptop"]
  }
}
```

`--route <komut>` seçeneğini pre-push kancası gibi betiklerde kullanabilirsiniz. Bilgisayarınızın adı iki listede de varsa komut uzak bilgisayarda çalışır. Uzak bilgisayara ulaşılamazsa araç bir uyarı verir ve komutu kendi bilgisayarınızda çalıştırır. Uzak bilgisayarda başlamış bir işi kendi bilgisayarınızda tekrar çalıştırmaz.

`--hook`, `PreToolUse` biçimini destekleyen kodlama ajanları içindir. Ajan bir komutu çalıştırmadan önce bu kanca komutu denetler. Kancayı nasıl tanıtacağınız kullandığınız ajana bağlıdır.

- **Hangi bilgileri alır?** Standart girdiden `tool_name`, `tool_input.command` ve `cwd` alanlarını içeren bir JSON nesnesi okur. `Bash` ve `PowerShell` adlı araçları denetler.
- **Neyi reddeder?** Bilgisayar `remoteOnlyComputers` listesindeyse ağır komutları reddeder ve bunların yerine kullanabileceğiniz `runthere` komutunu önerir. `tsc`, tam kapsamlı `jest`, `vitest` ve `eslint` çalıştırmaları, `next build` ve `playwright test` ağır sayılan komutlar arasındadır. Kanca, kabuğa metin olarak iletilen komutları da denetler, örneğin `bash -c`, `cmd /c` ya da `powershell -Command` ile verilenleri. Bilgisayar `strictComputers` listesinde de varsa tek bir test dosyasını çalıştırmak, belirli dosyalarda `eslint` çalıştırmak ve paket kurmak da ağır işlem sayılır.
- **Neye izin verir?** Uzak bilgisayar yanıt vermezse kanca bunu bildirir ve komutun çalışmasına izin verir. İçinde `RUNTHERE_LOCAL=1` geçen komutları denetlemez.

## Nasıl çalışır

1. Araç ayrı bir Git indeksi kullanarak çalışma klasörünüzün o anki halinden bir commit oluşturur. Dosyalarınız, kendi indeksiniz ve dalınız değişmez. Yalnızca Git'in değişmiş gördüğü dosyalar yeniden okunur.
2. `origin` bir HTTPS ya da GitHub adresiyse uzak bilgisayar commit'leri oradan çekmeyi dener. Eksik kalan commit'ler Git bundle biçiminde `scp` ile gönderilir.
3. Araç boş bir çalışma kopyası seçer ya da yeni bir tane oluşturur. Bütün kopyalar kullanımdaysa iş bekler.
4. Bağımlılık dosyaları aynıysa çalışma kopyası ana kopyadaki paketlere bağlanır. Dosyalar farklıysa paketler çalışma kopyasına kurulur.
5. Komut normalden düşük öncelikle çalışır. Standart hata çıktısı dahil bütün çıktıyı kendi terminalinizde görürsünüz.

İş kaydında her işin bir adı vardır. Bu ad, bilgisayar adıyla dal adından ya da dal adı yerine verdiğiniz `--name` değerinden oluşur. Hangi çalışma kopyasının tercih edileceğini de işin adı belirler. Ad 60 karakterden uzunsa araç adı kısaltır ve sonuna tam adın özet değerini (hash) ekler. Böylece yalnızca sonları farklı olan iki uzun dal adı birbirine karışmaz.

### Çalışma kopyasının temizlenmesi

Her işten önce araç, çalışma kopyasını gönderdiğiniz dosyalarla aynı hale getirir. Git'in izlemediği dosyaları `git clean` ile siler. Git'in yok saydığı dosyalar ve iç içe depolar yerinde kalır.

- Windows'ta Git bazı dosyaları adları yüzünden silemez. Örneğin `aux.txt` adlı bir dosyada ya da adı noktayla biten bir dosyada bu sorun yaşanabilir. Araç bu dosyaları uzun yollarını kullanarak siler. Bunu yaparken bağlantıları izlemez ve yaptığı işlemi tek satırda bildirir.
- `name.` gibi bir dosyayı silmek, Git'in izlediği `name` dosyasını da silebilir. Bu yüzden araç her temizlikten sonra izlenen dosyalardan eksik olanları bulup geri yükler.
- Bazen bir dosya silinemez ya da Git'in izlediği bir dosya geri yüklenemez. Örneğin dosya başka bir programda açık olabilir. Bu durumda komut çalışmaz ve çıkış kodu 125 olur.
- `--stdin` kullandığınızda girdi, çalışma kopyasında o işe özgü adı olan bir dosyaya yazılır. Var olan bir dosyanın üzerine yazılmaz.
- Çalışma kopyası için öncekinden farklı paketler gerekiyorsa `node_modules` klasörü silinir. Ardından paketler yeniden kurulur ya da bağlanır.
- Yarıda kalan bir işten Git kilit dosyaları kalabilir. Araç bunları ana kopyadan ve çalışma kopyasından siler. Çalışmakta olan bir Git sürecine ait olabilecek kilitleri ise olduğu gibi bırakır.
- Yarıda kalan bir işten aktarım dosyaları, geçici betikler, komut dosyaları ve çıktı dosyaları da kalabilir. Aradan 24 saat geçtikten sonra çalıştırılan bir iş bunları siler.
- İş kaydında en son 500 komutun çıktısı saklanır. Saklanan çıktıların toplam boyutu 200 MB'ı geçmez. Geri kalan çıktılar silinir.
- Araç bu temizlik sırasında yalnızca kendi kullandığı adlandırma biçimine uyan dosya ve klasörleri siler. `<remoteFolder>-work` ya da `runthere-log` içindeki diğer dosya ve klasörlerinize dokunmaz.

Uzak bilgisayarda `%USERPROFILE%` altında aşağıdaki dosya ve klasörler kalır.

| Yol | İçerik |
|---|---|
| `<remoteFolder>` | Git geçmişiyle birlikte projenin ana kopyası |
| `<remoteFolder>.lock`, `<remoteFolder>.install` | Ana kopyanın kilit dosyası ve kurulum durumu |
| `<remoteFolder>-work\slot-<bilgisayar>-<n>` | Çalışma kopyaları ve yanlarında bulunan küçük durum dosyaları |
| `runthere-log` | İş kaydı ve saklanan çıktılar |

Bir iş yarıda kalırsa aşağıdaki dosyalar da geride kalabilir.

- `<remoteFolder>.proof`
- `<remoteFolder>.<iş kimliği>.leftover`
- Adı `runthere-run-` ile başlayan dosyalar
- Adı `runthere-` ile başlayıp `.bundle` ya da `.package` ile biten dosyalar

### Özel depolar

Uzak bilgisayarın `origin` için okuma izni olması gerekmez. Bu izin yoksa eksik commit'lerin tamamı sizin bilgisayarınızdan gönderilir.

Uzak bilgisayarın commit'leri doğrudan depodan çekmesini istiyorsanız aşağıdaki iki adımı uygulayın.

1. Uzak bilgisayara yalnızca okuma yetkisi olan bir deploy key verin.
2. Uzak bilgisayarda HTTPS adresini bir SSH takma adına yönlendirin.

Aşağıdaki örnekte `github-readonly`, uzak bilgisayarın SSH ayarlarında tanımlı bir takma addır.

```sh
git config --global url.git@github-readonly:owner/app.git.insteadOf https://github.com/owner/app.git
```

## Sınırlar

- Uzak bilgisayarda komutlar `cmd.exe` üzerinden çalışır. Başka bir kabuk gerektiren komutun o kabuğu kendisinin başlatması gerekir.
- Varsayılan ayarlar npm kullanan bir Node.js projesine göre hazırlanmıştır.
- Çalışma kopyaları tekrar kullanılır. Önceki işlerden kalan önbellekler ve Git'in yok saydığı dosyalar çalışma kopyasında duruyor olabilir.
- Alt modüllerin ve iç içe depoların içeriği gönderilmez.
- `skip-worktree` ya da `assume-unchanged` olarak işaretlenmiş dosyalarda yaptığınız yerel değişiklikler gönderilmez.
- Çok uzun komut satırları reddedilir. Uzun listeler için `--stdin` ya da bir dosya kullanın.
- Komut parametreleri satır sonu içeremez.
- Metin dosyalarının satır sonları uzak bilgisayarda farklı olabilir, çünkü orada o bilgisayarın Git ayarı (`core.autocrlf`) geçerlidir. Projenizdeki bir `.gitattributes` dosyası, örneğin `* text=auto eol=lf` satırıyla, satır sonlarını her yerde aynı yapar.
- `.gitattributes` içindeki bir kuralı değiştirirseniz, kendisi değişmemiş dosyalar `git status` çıktısındaki gibi değişmemiş sayılır ve commit edildikleri haliyle gönderilir.

## Sorun giderme

**Kurulum çalışmıyor ve nedenini bulamıyorsunuz.** `--doctor` komutunu çalıştırın ve `what to do:` ile başlayan satırlardaki önerileri uygulayın.

**"no connection" (çıkış kodu 255).** Uzak bilgisayarın açık olduğundan ve `ssh runthere` komutunun size bir şey sormadan bağlantı kurabildiğinden emin olun. Farklı bir takma ad kullanıyorsanız `RUNTHERE_HOST` değerini denetleyin.

**"the ssh login shell of the remote machine is not PowerShell".** `DefaultShell` değerini [Elle kurulum](setup.tr.md#elle-kurulum) bölümünde anlatıldığı gibi ayarlayın.

**Dosya adı yüzünden "TRANSFER BLOCKED" iletisini alıyorsunuz.** Dosya gerçekten gizli bilgi içeriyorsa dosyanın yolunu `.gitignore` dosyasına ekleyin. Dosya zararsızsa bir defaya mahsus izin vermek için `--allow-secret`, kalıcı izin vermek için `allowSecrets` kullanın. Desenin başındaki `/` depo kökünü belirtir. Git Bash kullanıyorsanız bunun yerine `./` yazın.

**Paket boyutu yüzünden "TRANSFER BLOCKED" iletisini alıyorsunuz.** Paketin boyutu `sendLimitMb` değerini aşıyor. İletide en büyük dosyaların listesini görebilirsiniz. Gönderilmesi gerekmeyen dosyaları `.gitignore` dosyasına ekleyin ya da boyut sınırını yükseltin.

**Uzak bilgisayardaki klasör için "does not belong to this tool" iletisini alıyorsunuz.** Uzak bilgisayarda projenizle aynı adı taşıyan bir klasör zaten var. `remoteFolder` ile başka bir ad belirleyin. İlk kurulumun yarıda kalması da böyle bir klasör bırakabilir. Bu durumda ihtiyacınız olan dosyaları saklayıp uzak bilgisayardaki klasörü silin. `--check` bu klasörü "FOREIGN" olarak gösterir.

**"all 4 work copies of this computer busy, waiting ...".** Bilgisayarınızdan gönderilen diğer işler henüz bitmedi. Yeni iş en fazla 30 dakika bekler. Bu sürede bir çalışma kopyası boşalmazsa iş 125 çıkış koduyla sonlanır.

**"untracked files could not be removed from the work copy" (çıkış kodu 125).** Bir dosya başka bir programda açık ya da dosyayı silmek için gereken izin eksik. İletide hangi dosyaların silinemediğini görebilirsiniz. Dosyayı kullanan programı kapatıp işi yeniden çalıştırın.

**"RESULT UNKNOWN" (çıkış kodu 122).** İş yine de tamamlanmış olabilir. Durumunu öğrenmek için `--history` ve `--show-output <iş numarası>` çıktılarına bakın.

**Sonuç dosyaları geri gelmiyor.** Dosya yollarını depo kökünden başlayarak yazın. Yalnızca iş sırasında yazılan dosyalar geri alınır. Bağlantılar ve `.git` atlanır.

**Diskte az yer kaldı.** C sürücüsündeki boş alan 100 GB'ın altına düştüğünde `--check` uyarı verir. Diskteki alanı çalışma kopyaları ve Windows arama hizmetinin (WSearch) dizini kullanıyor olabilir.

- Bu hizmet çalışıyorsa `--check` hizmeti kapatmak için gereken komutları da gösterir. Bu komutlar Windows'un arama dizini oluşturma özelliğini bütün bilgisayarda devre dışı bırakır.
- Bir çalışma kopyasını silmeden önce hiçbir işin çalışmadığından emin olun.
- Ardından `cmd.exe` içinde `rmdir node_modules` komutunu çalıştırarak `node_modules` bağlantısını kaldırın. Bazı silme komutları bağlantıyı izler ve ana kopyadaki paketleri silebilir.
