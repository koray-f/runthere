# Kurulumun ayrıntıları

[README](../README.tr.md) · [English](setup.md)

Kısa yol [hızlı başlangıçta](../README.tr.md#hızlı-başlangıç). Bu sayfa iki kurulum aracının ne yaptığını, aynı işi elle nasıl yapacağınızı ve her şeyi nasıl geri alıp kaldıracağınızı anlatır.

## `setup-remote.ps1` ne yapar

Betik uzak bilgisayarda çalışır. `-WhatIf` ile yalnızca mevcut ayarları okur ve planı gösterir. Bunun dışında yönetici olarak açılmış PowerShell ister, planı gösterir ve herhangi bir değişiklik yapmadan önce onayınızı alır. `-Yes` seçeneğini kullanırsanız onay sormaz.

Betik yalnızca eksik olanı değiştirir:

- Windows'un isteğe bağlı özelliklerinden biri olan OpenSSH sunucusunu kurar.
- Yerel alt ağdan 22 numaralı porta SSH bağlantılarına izin verir. Mevcut bir kural daha az adrese izin veriyorsa bu kurala yeni adres eklemez. Uzak bilgisayarın bağlı olduğu ağ Public (ortak ağ) olarak işaretliyse ve betik kuralı oluşturur ya da daraltırsa, kural bu ağ profilini de kapsar. Betik bunu size bildirir.
- Windows PowerShell'i SSH ile oturum açıldığında çalışacak kabuk olarak ayarlar. **Bu ayar o bilgisayardaki bütün SSH girişlerini etkiler.**
- SSH hizmetini başlatır ve bundan sonra otomatik olarak başlayacak şekilde ayarlar.
- `-PublicKeyFile` ile bir açık anahtar verirseniz bu anahtarı ekler.

Betik, SSH'nin parolayla girişi kabul edip etmediğine dokunmaz. Git ve Node.js kurmaz ama bunlardan biri eksikse size bildirir.

İşlem bitince gönderen bilgisayarda çalıştıracağınız komutu ve uzak bilgisayarın parmak izini gösterir. Bir değişiklik yaptıysa bunu geri almak için kullanabileceğiniz komutları da gösterir ve `C:\ProgramData\ssh\runthere-undo-<tarih>-<saat>.txt` dosyasına kaydeder.

Çıkış kodu 0 ise işlem tamamlanmış, 1 ise bir hata oluşmuş, 2 ise işleme onay verilmemiş demektir.

Güvenlik duvarında bağlantıyı engelleyen bir kural bulursa durur. Yerel ağ dışındaki adreslere izin veren bir kural devre dışı olsa bile yine durur.

## `--setup` ne yapar

Komut gönderen bilgisayarda çalışır. Komut önce yapılacak işlemleri gösterir ve onayınızı ister. Onay verdiğinizde, SSH anahtarınız yoksa bir tane oluşturur. Ardından açık anahtarı uzak bilgisayara kopyalar ve `~/.ssh/config` dosyasına bir takma ad ekler.

Bağlandığınız hesap yöneticiyse bu anahtarla uzak bilgisayardaki bütün yönetici hesaplarına giriş yapılabilir.

Parolayı yalnız `ssh` sorar. Araç parolanızı okumaz ve saklamaz. Parolanızı yazarken ekranda hiçbir şey görünmez.

İlk bağlantıda `ssh` bir parmak izi gösterir. Yalnızca bu parmak izi betiğin gösterdiğiyle aynıysa devam edin.

`--dry-run` planı gösterir ve hiçbir şeyi değiştirmez. `--yes` ise size sormadan planı onaylar.

## Yöneticilerin anahtar dosyası

Yönetici hesapları ortak bir anahtar dosyası kullanır. Bu dosyadaki bir anahtarla o bilgisayardaki bütün yönetici hesaplarına giriş yapılabilir. `setup-remote.ps1` de `--setup` da bunu siz onay vermeden önce size söyler.

Dosya boş değilse ikisi de dosyanın kime ait olduğunu ve kimlerin dosyaya yazabildiğini denetler. Yönetici olmayan bir hesap dosyanın sahibiyse ya da dosyaya yazabiliyorsa işlem durur ve dosya olduğu gibi kalır. `setup-remote.ps1` bu denetimi `-PublicKeyFile` verdiğinizde yapar.

## Parolasız hesap

Uzak bilgisayardaki hesabın parolası yoksa Windows o hesapla SSH üzerinden parolayla oturum açılmasına izin vermez. Bu durumda aşağıdaki adımları izleyin.

1. Önce gönderen bilgisayarda [elle kurulumun 2. adımındaki](#2-ssh-anahtarı) `ssh-keygen` komutuyla `runthere_ed25519` adlı anahtarı oluşturun.
2. Uzak bilgisayara yalnızca `.pub` dosyasını kopyalayın.
3. Aşağıdaki komutla bu dosyayı betiğe verin.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile .\runthere_ed25519.pub
```

Ardından `--setup` komutunu hızlı başlangıçta anlatıldığı gibi çalıştırın.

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

## Geri alma ve kaldırma

**`setup-remote.ps1` değişikliklerini geri almak.** Betiğin gösterdiği komutları yönetici olarak açılmış PowerShell'de, aynı sırayla çalıştırın. Komutlar `C:\ProgramData\ssh\runthere-undo-<tarih>-<saat>.txt` dosyasında da durur. Birden fazla dosya varsa en yenisinden başlayın. Geri alma komutları yalnızca sistemi taklit eden otomatik testlerde çalıştırıldı.

**`runthere` aracını kaldırmak.** Önce hiçbir işin çalışmadığından emin olun. `<...>` içinde yazılan adların açıklamalarını [Nasıl çalışır](reference.tr.md#nasıl-çalışır) bölümünde bulabilirsiniz.

Uzak bilgisayarda aşağıdaki işlemleri yapın.

- `%USERPROFILE%` altındaki `<remoteFolder>`, `<remoteFolder>-work`, `runthere-log`, `<remoteFolder>.lock` ve `<remoteFolder>.install` dosya ve klasörlerini silin.
- O bölümde adı geçen, yarıda kalmış işlerin bıraktığı dosyalar varsa onları da silin.
- `authorized_keys` ya da `administrators_authorized_keys` dosyasından anahtarınızın bulunduğu satırı silin.

Gönderen bilgisayarda aşağıdaki işlemleri yapın.

- `~/.runthere` ve `~/runthere-results` klasörlerini silin. Geri aldığınız sonuç dosyaları ikinci klasörde bulunur.
- `~/.ssh/config` dosyasındaki `Host runthere` bloğunu ve anahtar dosyalarını silin.

Bu işlemlerden sonra OpenSSH sunucusu, güvenlik duvarı kuralı ve oturum kabuğu ayarı yerinde kalır. Bunları yalnızca başka hiçbir kişi ya da program kullanmıyorsa kaldırın.
