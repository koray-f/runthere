# runthere

[English](README.md)

`runthere` ile kendi bilgisayarınızdan bir komut verip onu yerel ağınızdaki başka bir bilgisayarda çalıştırabilirsiniz. Örneğin testlerinizi çalıştırabilir, tip denetimi yapabilir ya da projenizi derleyebilirsiniz.

`runthere`, Git çalışma klasörünüzü o anki haliyle diğer bilgisayara gönderir. Henüz commit etmediğiniz değişiklikler de buna dahildir. Komutun çıktısını ve çıkış kodunu kendi terminalinizde görürsünüz.

Araç tek bir Node.js dosyasından oluşur. Başka bir paket kurmanız gerekmez.

**Durum:** otomatik testler geçti. İki Windows 10 bilgisayar arasında yapılan iki kısa deneme de başarılı oldu. Araç henüz başka ortamlarda kullanılmadı. Ayrıntıları [Denenen ve denenmeyen ortamlar](#denenen-ve-denenmeyen-ortamlar) bölümünde bulabilirsiniz.

```sh
node ../runthere/runthere.cjs npx tsc --noEmit
```

## Hızlı başlangıç

İşin içinde iki bilgisayar var. Üzerinde çalıştığınız bilgisayara **gönderen bilgisayar**, komutu çalıştıracak olana da **uzak bilgisayar** diyoruz.

Önce `setup-remote.ps1` betiğiyle uzak bilgisayarı hazırlayacaksınız. Ardından `--setup` ile kendi bilgisayarınızı ona bağlayacaksınız.

Betiği çalıştırmadan önce okuyun. Adımları elle yapmak isterseniz [Elle kurulum](#elle-kurulum) bölümüne bakın.

**Neler denendi?** Aksi belirtilmedikçe denemeler bu sürümün daha önceki bir haliyle, GitHub'ın geçici Windows Server bilgisayarlarında yapıldı. Bu denemelerde aynı bilgisayar hem komutu gönderdi hem de çalıştırdı.

- Server 2022 ve 2025'te yönetici hesabıyla `--setup` başarıyla tamamlandı. Anahtar dosyasının izinleri doğrulandı, takma adla giriş yapıldı ve `--doctor` denetimi geçti. Gerçek bir iş de başarıyla çalıştı ve çıkış kodu geri geldi. Parolayı bir insan değil, bir program sözde terminale yazdı.
- Server 2022'de `setup-remote.ps1` ilk kurulumu sıfırdan tamamladı.
- Server 2025'te SSH sunucusu kurulu geliyor. Bu durumda kurulum başarıyla tamamlandı. Sunucuyu kaldırıp yeniden kurma işlemi ise 7 dakikalık süre içinde bitmedi.
- Standart hesap, ayrı bir Windows 10 bilgisayarda daha eski bir sürümle denendi. Bu denemede `ssh` çağrıları küçük bir program üzerinden yapıldı. Parolayı dosyalarda arayan tarama 6 kilitli dosyayı okuyamadı.
- Bu sürümle yapılan denemede bir insan, iki Windows 10 bilgisayar arasında yönetici hesabıyla `--setup` komutunu çalıştırdı. Parolayı kendisi yazdı. Kurulum tamamlandıktan sonra parola girmeden oturum açabildi.

**İki ayrı bilgisayar arasında güvenlik duvarı kuralı ve Windows 10 ya da 11'de sıfırdan ilk kurulum denenmedi.** Bu Windows sürümlerinde betik yalnız `-WhatIf` ile ve herhangi bir değişiklik gerektirmeyen bir bilgisayarda çalıştırıldı.

**Aşağıdaki özellikler bu denemelerden sonra eklendi ve yalnız otomatik testlerle denetlendi.**

- Yönetici hesapları ortak bir anahtar dosyası kullanır. Bu dosyadaki bir anahtarla o bilgisayardaki bütün yönetici hesaplarına giriş yapılabilir. `setup-remote.ps1` de `--setup` da bunu siz onay vermeden önce size söyler.
- Dosya boş değilse ikisi de dosyanın kime ait olduğunu ve kimlerin dosyaya yazabildiğini denetler. Yönetici olmayan bir hesap dosyanın sahibiyse ya da dosyaya yazabiliyorsa işlem durur ve dosya olduğu gibi kalır. `setup-remote.ps1` bu denetimi `-PublicKeyFile` verdiğinizde yapar.
- `setup-remote.ps1`, güvenlik duvarında bağlantıyı engelleyen bir kural bulursa durur. Yerel ağ dışındaki adreslere de izin veren bir kural devre dışı olsa bile betik yine durur.

**1. Uzak bilgisayarda betiği indirin ve okuyun.**

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
```

**2. Uzak bilgisayarda önce betiğin neleri değiştireceğine bakın.** Betiği `-WhatIf` ile çalıştırdığınızda yalnızca mevcut ayarları okur ve yapmayı planladığı değişiklikleri gösterir.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Ardından PowerShell'i yönetici olarak açın, aynı klasöre geçin ve aşağıdaki komutu çalıştırın.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

Betik planı yeniden gösterir ve herhangi bir değişiklik yapmadan önce onayınızı ister. `-Yes` seçeneğini kullanırsanız onay sormaz.

Betik yalnızca eksik olanı değiştirir:

- Windows'un isteğe bağlı özelliklerinden biri olan OpenSSH sunucusunu kurar.
- Yerel alt ağdan 22 numaralı porta SSH bağlantılarına izin verir. Mevcut bir kural daha az adrese izin veriyorsa bu kurala yeni adres eklemez. Uzak bilgisayarın bağlı olduğu ağ Public (ortak ağ) olarak işaretliyse ve betik kuralı oluşturur ya da daraltırsa, kural bu ağ profilini de kapsar. Betik bunu size bildirir.
- Windows PowerShell'i SSH ile oturum açıldığında çalışacak kabuk olarak ayarlar. **Bu ayar o bilgisayardaki bütün SSH girişlerini etkiler.**
- SSH hizmetini başlatır ve bundan sonra otomatik olarak başlayacak şekilde ayarlar.
- `-PublicKeyFile` ile bir açık anahtar verirseniz bu anahtarı ekler.

Betik, SSH'nin parolayla girişi kabul edip etmediğine dokunmaz. Git ve Node.js kurmaz ama bunlardan biri eksikse size bildirir.

İşlem bitince gönderen bilgisayarda çalıştıracağınız komutu ve uzak bilgisayarın parmak izini gösterir. Bir değişiklik yaptıysa bunu geri almak için kullanabileceğiniz komutları da gösterir ve `C:\ProgramData\ssh\runthere-undo-<tarih>-<saat>.txt` dosyasına kaydeder.

Çıkış kodu 0 ise işlem tamamlanmış, 1 ise bir hata oluşmuş, 2 ise işleme onay verilmemiş demektir.

**3. Gönderen bilgisayarda betiğin gösterdiği komutu çalıştırın.** `ssh` size soru sorabileceği için komutu bir PowerShell ya da `cmd` penceresinde çalıştırın.

```sh
node ../runthere/runthere.cjs --setup <account>@<address>
```

Komut önce yapılacak işlemleri gösterir ve onayınızı ister. Onay verdiğinizde, SSH anahtarınız yoksa bir tane oluşturur. Ardından açık anahtarı uzak bilgisayara kopyalar ve `~/.ssh/config` dosyasına bir takma ad ekler.

Bağlandığınız hesap yöneticiyse bu anahtarla uzak bilgisayardaki bütün yönetici hesaplarına giriş yapılabilir.

Parolayı yalnız `ssh` sorar. Araç parolanızı okumaz ve saklamaz. Parolanızı yazarken ekranda hiçbir şey görünmez.

İlk bağlantıda `ssh` bir parmak izi gösterir. Yalnızca bu parmak izi betiğin gösterdiğiyle aynıysa devam edin.

`--dry-run` planı gösterir ve hiçbir şeyi değiştirmez. `--yes` ise size sormadan planı onaylar.

**4. Kurulumu denetleyin.** `--setup` kurulumun sonunda bu denetimi zaten yapar. Daha sonra tekrarlamak isterseniz deponuzun içinde aşağıdaki komutu çalıştırın.

```sh
node ../runthere/runthere.cjs --doctor
```

**Parolasız hesap.** Uzak bilgisayardaki hesabın parolası yoksa Windows o hesapla SSH üzerinden parolayla oturum açılmasına izin vermez. Bu durumda aşağıdaki adımları izleyin.

1. Önce gönderen bilgisayarda [elle kurulumun 2. adımındaki](#2-ssh-anahtarı) `ssh-keygen` komutuyla `runthere_ed25519` adlı anahtarı oluşturun.
2. Uzak bilgisayara yalnızca `.pub` dosyasını kopyalayın.
3. Aşağıdaki komutla bu dosyayı betiğe verin.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile .\runthere_ed25519.pub
```

Ardından `--setup` komutunu yukarıda anlatıldığı gibi çalıştırın.

## Ne zaman işe yarar

- Ağır testleri ve derlemeleri aynı ağdaki ikinci bir Windows bilgisayarınızda çalıştırmak istiyorsunuz.
- Değişikliklerinizi commit ya da push etmeden önce denemek istiyorsunuz.
- Birden fazla Git worktree ile çalışıyor ve her birini ayrı ayrı denetlemek istiyorsunuz.

## Ne zaman işe yaramaz

- Komutun kendi bilgisayarınızdaki dosyaları değiştirmesi gerekiyor, ama uzak bilgisayarda yapılan değişiklikler orada kalır.
- Komutun çalışması için etkileşimli bir terminal gerekiyor.
- Uzak bilgisayarda Linux ya da macOS var, oysa o tarafta yalnız Windows desteklenir.
- İki bilgisayar aynı yerel ağda bulunmuyor ve internet üzerinden kullanım desteklenmez.

## Gereksinimler

**Gönderen bilgisayar**

- Node.js 18 veya üzeri
- Git
- OpenSSH istemcisi (`ssh` ve `scp`)
- En az bir commit içeren bir Git deposu

**Uzak bilgisayar**

- OpenSSH sunucusu kurulu bir Windows bilgisayar
- SSH oturum kabuğu olarak ayarlanmış Windows PowerShell
- Hiçbir şey sormadan, anahtarla çalışan bir SSH girişi
- Git ve projenizin gerektirdiği araçlar. Varsayılan ayarlarda Node.js ve npm kullanılır.

Başlamadan önce [Denenen ve denenmeyen ortamlar](#denenen-ve-denenmeyen-ortamlar) bölümüne bakın.

## Elle kurulum

**1. ve 2. adımdaki komutlar bu haliyle hiçbir bilgisayarda çalıştırılmadı.** 1. adımdaki komutlar ve 2. adımın son bloğundaki komutlar yönetici yetkisi gerektirir ve sistem ayarlarını değiştirir. Çalıştırmadan önce bu komutları okuyun.

### 1. Uzak bilgisayarda SSH sunucusu

Uzak bilgisayar gereksinimleri zaten karşılıyorsa bu adımı atlayın. Karşılamıyorsa o bilgisayarda PowerShell'i yönetici olarak açın.

İlk bloktaki komutlar OpenSSH sunucusunu kurar ve ardından güvenlik duvarı kuralını denetler. Kural yoksa yalnızca yerel alt ağdan gelen bağlantılara izin veren bir kural oluşturur. Kural zaten varsa değiştirmeden ayarlarını gösterir.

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

Yeni kural yalnızca özel ağlarda ve etki alanı ağlarında geçerlidir. `Get-NetConnectionProfile` etkin ağı `Public` olarak gösteriyorsa SSH bağlantıları engellenmeye devam eder. Bu ağa güveniyorsanız `Set-NetConnectionProfile -InterfaceAlias '<InterfaceAlias>' -NetworkCategory Private` komutuyla ağı özel olarak işaretleyin.

Blok bir kural gösterdiyse onu ya kurulum ya da başka biri oluşturmuştur. Devam etmeden önce aşağıdaki ayarları denetleyin.

- Kuralın yönü `Inbound`, eylemi `Allow`, protokolü `TCP` ve port numarası 22 olmalı. Bu değerler farklıysa kural başka bir amaçla oluşturulmuş olabilir ya da SSH bağlantılarını engelliyor olabilir. Nedenini öğrenmeden kuralı değiştirmeyin.
- `RemoteAddress` değeri `Any` ise bilgisayara ulaşabilen her adresten bağlantı kurulabilir. Kuralı yerel alt ağla sınırlamak için `Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -RemoteAddress LocalSubnet` komutunu kullanın.
- `RemoteAddress` alanında adresler tek tek yazılmışsa listeyi değiştirmeyin, çünkü `LocalSubnet` seçeneği listedekinden daha fazla bilgisayara izin verebilir. Yalnızca gönderen bilgisayarın listede olup olmadığını denetleyin.
- `Profile` alanında etkin ağın türü yoksa kural o ağda geçerli olmaz. Ağın türünü `Get-NetConnectionProfile` komutuyla öğrenebilirsiniz. Profil eklemek kuralın kapsamını genişletir. Bu yüzden `Public` profilini yalnızca güvendiğiniz bir ağda ekleyin.
- `Enabled` değeri `False` ise kuralı `Enable-NetFirewallRule -Name OpenSSH-Server-In-TCP` komutuyla etkinleştirin. Bunu ancak kuraldaki adreslerin doğru olduğundan emin olduktan sonra yapın.

Ardından PowerShell'i oturum kabuğu olarak ayarlayın ve sunucuyu başlatın.

```powershell
if (-not (Test-Path 'HKLM:\SOFTWARE\OpenSSH')) { New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' }
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -PropertyType String -Force `
  -Value "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"

Set-Service sshd -StartupType Automatic
Restart-Service sshd
```

Oturum kabuğu ayarı o bilgisayardaki bütün SSH girişleri için geçerlidir.

### 2. SSH anahtarı

Gönderen bilgisayarda bir anahtar oluşturun ve anahtarın açık kısmını ekrana yazdırın. `runthere` anahtar parolası istendiğinde yanıt veremez. Bu yüzden parolasız bir anahtar ya da SSH agent'a yüklenmiş bir anahtar kullanın.

```sh
ssh-keygen -t ed25519 -f "$HOME/.ssh/runthere_ed25519"
cat "$HOME/.ssh/runthere_ed25519.pub"
```

Ekranda gördüğünüz satırı uzak bilgisayardaki anahtar dosyasına ekleyin. Hangi dosyayı kullanacağınız, oturum açtığınız hesaba bağlıdır.

- Standart hesap kullanıyorsanız satırı `%USERPROFILE%\.ssh\authorized_keys` dosyasına ekleyin.
- Yönetici hesabı kullanıyorsanız satırı `C:\ProgramData\ssh\administrators_authorized_keys` dosyasına ekleyin. **Bu dosyadaki bir anahtarla o bilgisayardaki bütün yönetici hesaplarına giriş yapılabilir.** Erişimi sınırlamak istiyorsanız standart hesap kullanın.

Dosyanın son satırında satır sonu işareti bulunmayabilir. Bu durumda aşağıdaki komutlar önce bir satır sonu ekler. Böylece yeni anahtar bir önceki anahtarla aynı satıra yazılmaz.

Standart hesap kullanıyorsanız uzak bilgisayarda o hesapla oturum açın ve PowerShell'de aşağıdaki komutları çalıştırın.

```powershell
$file = "$env:USERPROFILE\.ssh\authorized_keys"
New-Item -ItemType Directory -Force (Split-Path $file)
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<ekrana gelen satır>' -Encoding ascii
```

Yönetici hesabı kullanıyorsanız PowerShell'i yönetici olarak açın. Dosyada daha önce eklenmiş anahtarlar olabilir. Önce bu anahtarları, dosyanın sahibini ve erişim izinlerini denetleyin.

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if (Test-Path $file) { Get-Content $file; Get-Acl $file | Format-List Owner, AccessToString }
```

Devam etmeden önce tanımadığınız bütün anahtarları silin. Yönetici olmayan bir hesap dosyanın sahibiyse ya da dosyaya yazabiliyorsa özellikle dikkatli olun, çünkü o hesap dosyaya bir anahtar eklemiş olabilir.

Ardından kendi anahtarınızı ekleyin ve dosyaya erişimi kısıtlayın.

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<ekrana gelen satır>' -Encoding ascii
icacls $file /setowner '*S-1-5-32-544'
icacls $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'
icacls $file
```

Son komut dosyaya kimlerin erişebildiğini gösterir. Listede yalnızca `NT AUTHORITY\SYSTEM` ve `BUILTIN\Administrators` olmalı. Windows başka bir dildeyse bu iki adı o dildeki karşılıklarıyla görürsünüz. Listede başka bir hesap varsa `icacls $file /remove '<hesap>'` komutuyla o hesabı kaldırın.

### 3. Gönderen bilgisayarda SSH takma adı

`~/.ssh/config` dosyasına aşağıdaki bloğu ekleyin. Araç varsayılan olarak `runthere` takma adını kullanır. `RUNTHERE_HOST` ortam değişkeniyle başka bir takma ad belirleyebilirsiniz.

```
Host runthere
  HostName 192.0.2.10
  User builder
  IdentityFile ~/.ssh/runthere_ed25519
  IdentitiesOnly yes
```

`192.0.2.10` ve `builder` örnek değerlerdir. Bunların yerine uzak bilgisayarın IPv4 adresini ve orada kullanacağınız hesabın adını yazın. Uzak bilgisayarda `ipconfig` komutuyla adresi öğrenebilirsiniz. Hesabın adı ise `whoami` çıktısında ters eğik çizgiden sonra gelir.

Bir kez elle bağlanıp sunucu anahtarını onaylayın. Onaylamadan önce uzak bilgisayarda `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` komutunu çalıştırın ve çıkan parmak izini bağlantı sırasında gösterilenle karşılaştırın. Aşağıdaki komut, SSH oturumunda Git ve Node.js'in kullanılabilir olup olmadığını da gösterir.

```sh
ssh runthere "git --version; node --version"
```

### 4. Araç

Herhangi bir paket kurmanız gerekmez. `runthere.cjs` dosyasını bu depodan alın, istediğiniz klasöre koyun ve `node` ile çalıştırın.

Örneklerde `runthere` klasörüyle proje klasörünüzün aynı üst klasörde olduğu varsayılıyor. Örneğin bu iki klasör `~/projects/runthere` ve `~/projects/app` olabilir.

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

1. Araç ayrı bir Git indeksi kullanarak çalışma klasörünüzün o anki halinden bir commit oluşturur. Dosyalarınız, kendi indeksiniz ve dalınız değişmez.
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

## Güvenlik

**`runthere` aracını yalnızca güvendiğiniz depolarla, bilgisayarlarla ve ağlarla kullanın. Onu yalnızca kendi yerel ağınızda çalıştırın.** Uzak bilgisayarın SSH portunu internete açmayın.

- **Komutlar yalıtılmış bir ortamda çalışmaz.** Komutlar uzak bilgisayardaki SSH hesabının yetkilerini kullanır. `runthere.json` dosyasındaki `install` ve `prepare` komutları da aynı yetkilerle çalışır. Depoyu siz yazmadıysanız aracı o depoda kullanmadan önce bu dosyayı okuyun.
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

## Sınırlar

- Uzak bilgisayarda komutlar `cmd.exe` üzerinden çalışır. Başka bir kabuk gerektiren komutun o kabuğu kendisinin başlatması gerekir.
- Varsayılan ayarlar npm kullanan bir Node.js projesine göre hazırlanmıştır.
- Çalışma kopyaları tekrar kullanılır. Önceki işlerden kalan önbellekler ve Git'in yok saydığı dosyalar çalışma kopyasında duruyor olabilir.
- Alt modüllerin ve iç içe depoların içeriği gönderilmez.
- `skip-worktree` ya da `assume-unchanged` olarak işaretlenmiş dosyalarda yaptığınız yerel değişiklikler gönderilmez.
- Çok uzun komut satırları reddedilir. Uzun listeler için `--stdin` ya da bir dosya kullanın.
- Komut parametreleri satır sonu içeremez.

## Testler

Aracı kullanmak için ek paket gerekmez. Testleri çalıştırmak içinse Jest, ts-jest ve TypeScript gerekir. Bu paketler yalnızca bu depoya kurulur.

```sh
npm install
npm test
```

Uzak bilgisayarda çalışacak betiği sınayan testlerin çoğu Windows gerektirir. Bazı testlerin süre sınırı birkaç saniye ya da daha kısadır. Bu yüzden bilgisayar yoğunken bu testler başarısız olabilir. Böyle bir durumda testleri yeniden çalıştırın.

## Denenen ve denenmeyen ortamlar

Aşağıdaki denemeler yapıldı.

- Otomatik testler, Node.js 20 ve Windows PowerShell 5.1 kurulu tek bir Windows 10 bilgisayarda çalıştırıldı. Testlerde `ssh` yerine onun davranışını taklit eden bir program kullanılır. Son çalıştırmada 528 test geçti, 3 test atlandı. Atlanan testlerden ikisi `--dry-run` çalışırken bir sinyal göndererek işlemi durdurur. Bu iki test Windows'ta çalışmaz. Üçüncü test ise yönetici yetkisi olmayan bir oturum gerektirir.
- Node.js 20 kurulu iki Windows 10 bilgisayar arasında, paket gerektirmeyen küçük bir projeyle deneme yapıldı. Bu denemede `--doctor`, `--check`, `--dry-run`, ilk kurulum, commit edilmemiş değişiklikler, çıkış kodları, `--sequence`, `--collect`, `--stdin`, `--timeout`, gizli dosya denetimi, `--history` ve `--show-output` sınandı.
- 27 Aralık 2026'da aynı iki bilgisayar arasında, tek npm paketi kullanan küçük bir örnek projeyle ikinci bir deneme yapıldı. Her durum en az 3 kez çalıştırıldı.
  - Paket kurulumu: paket ilk işte kuruldu, değişiklik yapılmayan sonraki işlerde yeniden kurulmadı.
  - İki ayrı daldan ve aynı klasörden aynı anda iki iş çalıştırma.
  - Sözde terminalde Ctrl+C ile iptal. Uzak bilgisayarda işe ait süreç kalmadı.
  - Bağlantının kopması. Bunun için gönderen bilgisayardaki `ssh` süreci kapatıldı. `runthere` 122 koduyla döndü, iş `--grace` süresi dolunca durdu ve sonraki iş sorunsuz çalıştı.
- GitHub'daki bir iş akışı, her değişiklikte geçici Windows Server bilgisayarlarında çalışır. Otomatik testler orada Windows Server 2025 üzerinde, Node.js 20 ve 24 ile çalıştırılır. Windows Server 2022 ve 2025'te ayrıca ilk kurulum, paket kurulumu, aynı anda iki iş, Ctrl+C ve bağlantının kopması denenir. Bu denemelerde aynı bilgisayar hem gönderen hem uzak bilgisayardır.

Aşağıdakiler denenmedi.

- Gerçek bir uzak bilgisayarda `origin` adresinden commit çekme
- Bağlantının ağ yüzünden kopması (kablo, Wi-Fi, uyku modu)
- Bu dosyadaki elle kurulum komutları ve kaldırma adımları. Elle kurulum komutları bu haliyle hiçbir bilgisayarda çalıştırılmadı.
- Windows 10 ya da 11'de `setup-remote.ps1` ile ilk kurulum ve iki ayrı bilgisayar arasında güvenlik duvarı kuralı. Yapılan denemeleri [Hızlı başlangıç](#hızlı-başlangıç) bölümünde bulabilirsiniz. Betiğin otomatik testlerinde gerçek sistemin davranışı taklit edilir.
- Gönderen bilgisayarda Linux ya da macOS kullanımı
- İki bilgisayar arasında Node.js'in 20 dışındaki sürümleri
- Windows 11 ve iki ayrı bilgisayar arasında Windows Server
- Uzak bilgisayarda oturum kabuğu olarak PowerShell 7 kullanımı
- Çalışan bir kodlama ajanında `--hook` kullanımı
- SSH agent'a yüklenmiş bir anahtarın kullanımı ve özel depolar için deploy key kurulumu

## Sorun giderme

**Kurulum çalışmıyor ve nedenini bulamıyorsunuz.** `--doctor` komutunu çalıştırın ve `what to do:` ile başlayan satırlardaki önerileri uygulayın.

**"no connection" (çıkış kodu 255).** Uzak bilgisayarın açık olduğundan ve `ssh runthere` komutunun size bir şey sormadan bağlantı kurabildiğinden emin olun. Farklı bir takma ad kullanıyorsanız `RUNTHERE_HOST` değerini denetleyin.

**"the ssh login shell of the remote machine is not PowerShell".** `DefaultShell` değerini [Elle kurulum](#elle-kurulum) bölümünde anlatıldığı gibi ayarlayın.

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

## Kaldırma

Önce hiçbir işin çalışmadığından emin olun. `<...>` içinde yazılan adların açıklamalarını [Nasıl çalışır](#nasıl-çalışır) bölümünde bulabilirsiniz.

Uzak bilgisayarda aşağıdaki işlemleri yapın.

- `%USERPROFILE%` altındaki `<remoteFolder>`, `<remoteFolder>-work`, `runthere-log`, `<remoteFolder>.lock` ve `<remoteFolder>.install` dosya ve klasörlerini silin.
- O bölümde adı geçen, yarıda kalmış işlerin bıraktığı dosyalar varsa onları da silin.
- `authorized_keys` ya da `administrators_authorized_keys` dosyasından anahtarınızın bulunduğu satırı silin.

Gönderen bilgisayarda aşağıdaki işlemleri yapın.

- `~/.runthere` ve `~/runthere-results` klasörlerini silin. Geri aldığınız sonuç dosyaları ikinci klasörde bulunur.
- `~/.ssh/config` dosyasındaki `Host runthere` bloğunu ve anahtar dosyalarını silin.

Bu işlemlerden sonra OpenSSH sunucusu, güvenlik duvarı kuralı ve oturum kabuğu ayarı yerinde kalır. Bunları yalnızca başka hiçbir kişi ya da program kullanmıyorsa kaldırın.

## Lisans

MIT lisansının ayrıntıları için [LICENSE](LICENSE) dosyasına bakın.
