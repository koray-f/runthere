# Neler denendi

[README](../README.tr.md) · [English](tested.md)

Denemelerde küçük örnek projeler kullanıldı. Bunlar `runthere` aracının sizin projenizde ya da ağınızda nasıl davranacağını göstermez.

## Windows 10'dan Windows 11'e

27 Aralık 2026'da, bu sürümün `runthere.cjs` dosyasıyla yapıldı. Gönderen bilgisayar: Windows 10 Pro, Node.js 20.10, Git 2.49. Uzak bilgisayar: Windows 11 Pro (derleme 26300), Node.js 26.15, Git 2.56. İki bilgisayarda da SSH ve takma ad önceden ayarlıydı.

Aşağıdakilerin her biri, tek bir npm bağımlılığı olan bir projeyle 3 kez çalıştırıldı:

- Paket ilk işte kuruldu. Değişiklik yapılmayan sonraki işlerde yeniden kurulmadı. Kilit dosyası değişince çalışma kopyası kendi paketlerini aldı.
- İki ayrı daldan ve aynı klasörden aynı anda iki iş. Her iş kendi dosyalarını gördü ve kendi çıkış kodunu döndürdü.
- Sanal terminalde (pseudo-terminal) Ctrl+C: komut çalışırken, iki kez basarak ve bir `prepare` adımı sırasında. Çıkış kodu 130 oldu, uzak bilgisayarda işe ait süreç kalmadı ve sonraki iş çalıştı.
- Bağlantının kopması. Bunun için gönderen bilgisayardaki `ssh` süreci kapatıldı. Çıkış kodu 122 oldu. İş ya `--grace` süresi dolunca durdu ya da bu süre içinde bitip kayda geçti.

Ctrl+C ve bağlantının kopması ayrıca başlangıçtan 0,3 ile 4,5 saniye sonrası arasındaki 8 anın her birinde birer kez denendi. Bu anların bazılarında kapatılacak bir bağlantı yoktu.

Şunlar paket gerektirmeyen bir projeyle ikişer kez çalıştırıldı: `--doctor`, `--check`, `--dry-run`, çıkış kodları, commit edilmemiş, yeni ve silinmiş dosyalar, dosya ve klasör adlarında Türkçe harfler, `--sequence`, `--collect`, `--stdin`, gizli dosya denetimi, `--history` ve `--show-output`. `--timeout` bir kez çalıştırıldı.

**Süre.** Bu projede ilk iş 9 saniye sürdü. Hiçbir değişiklik yokken `node -v` komutunu yinelemek 7,3 ile 8,4 saniye arasında sürdü. Yani komutun kendisi dışında bir işin maliyeti aşağı yukarı bu kadardır. Değişen dosyalar varken işler en çok 11,5 saniye sürdü.

**Kurulum.** Windows 11 bilgisayarda `setup-remote.ps1` yalnızca `-WhatIf` ile çalıştırıldı. Dört adımın dördünü de zaten yapılmış olarak bildirdi. Hizmet, oturum kabuğu, güvenlik duvarı kuralı ve anahtar dosyaları öncesinde ve sonrasında aynıydı.

## Windows 10'dan Windows 10'a

24-27 Aralık 2026 arasında, daha önceki sürümlerle yapıldı. İki bilgisayarda da Node.js 20 vardı.

- Paketler, aynı anda iki iş, Ctrl+C ve bağlantının kopması, en az üçer kez denendi.
- Paket gerektirmeyen küçük bir projeyle `--doctor`, `--check`, `--dry-run`, commit edilmemiş değişiklikler, çıkış kodları, `--sequence`, `--collect`, `--stdin`, `--timeout`, gizli dosya denetimi, `--history` ve `--show-output` denendi.
- `--setup` komutunu bir kişi yönetici hesabıyla elle çalıştırdı ve parolayı kendisi yazdı. Ardından parolasız giriş çalıştı. Bu, 0.2.0 sürümünün daha önceki bir haliydi.
- Standart hesapla `--setup`. Bu denemede `ssh` çağrıları küçük bir program üzerinden yapıldı. Uzak bilgisayarda bakılan dosyalarda parola bulunmadı, ancak 6 kilitli dosya okunamadı.

## Geçici Windows Server bilgisayarları

[GitHub'daki bir iş akışı](../.github/workflows/checks.yml) her değişiklikte Windows Server 2022 ve 2025'te çalışır. Orada aynı bilgisayar hem gönderen hem uzak bilgisayardır.

- `setup-remote.ps1`: Server 2022'de sıfırdan ilk kurulum. Server 2025'te SSH sunucusu kurulu gelir, betik oradan başlar. İkinci çalıştırma hiçbir şeyi değiştirmez. Güvenlik duvarı kuralı geri okunur ama ikinci bir bilgisayar bağlanmaz.
- Yönetici hesabıyla `--setup`: anahtar dosyasının izinleri, takma adla giriş, `--doctor` ve çıkış kodunu döndüren bir iş. Parolayı bir insan değil, bir program yazar.
- `-PublicKeyFile` ile, parolası olmayan bir yönetici hesabı.
- Paketler, aynı anda iki iş, Ctrl+C ve bağlantının kopması.

## Hazırlığın hızı

Her işten önce çalışma klasörünüz bir commit'e dönüştürülür. 6.435 dosyalı (101 MB) bir depoda bu adım 0,8 saniye sürdü. 0.2.0 sürümü Git'in zaten bildiği durumu kullanacak şekilde değiştirilmeden önce 2,3 saniye sürüyordu. Bunlar tek bir Windows 10 bilgisayarda 10'ar çalıştırmanın ortancasıdır. Küçük depolarda fark azdır.

## Otomatik testler

Otomatik testler her değişiklikte GitHub'da, Windows Server 2025 üzerinde Node.js 20 ve 24 ile çalışır. Testlerde `ssh` yerine onu taklit eden bir program, `setup-remote.ps1` testlerinde ise sistemi taklit eden bir ortam kullanılır.

27 Aralık 2026'da Windows 11 bilgisayarda Node.js 26 ile de çalıştırıldılar: 539 test geçti, 3 test atlandı. Atlananlardan ikisi `--dry-run` çalışırken bir sinyal göndererek işlemi durdurur ve Windows'ta çalışmaz. Üçüncüsü yönetici yetkisi olmayan bir oturum gerektirir.

Aracı kullanmak için ek paket gerekmez. Testleri çalıştırmak içinse Jest, ts-jest ve TypeScript gerekir. Bu paketler yalnızca bu depoya kurulur.

```sh
npm install
npm test
```

Uzak bilgisayarda çalışacak betiği sınayan testlerin çoğu Windows gerektirir. Bazı testlerin süre sınırı birkaç saniye ya da daha kısadır. Bu yüzden bilgisayar yoğunken bu testler başarısız olabilir. Böyle bir durumda testleri yeniden çalıştırın.

## Denenmeyenler

- Windows 10 ya da 11'de `setup-remote.ps1` ile sıfırdan ilk kurulum
- Windows 11 bir uzak bilgisayarla `--setup`
- Gönderen bilgisayarda Windows 11
- İki ayrı bilgisayar arasında güvenlik duvarı kuralı
- `setup-remote.ps1` betiğinin geri alma komutları, gerçek bir sistemde
- Elle kurulum komutları (bu haliyle) ve kaldırma adımları
- Gerçek bir uzak bilgisayarda `origin` adresinden commit çekme
- Bağlantının ağ yüzünden kopması (kablo, Wi-Fi, uyku modu)
- Gönderen bilgisayarda Linux ya da macOS
- İki bilgisayar arasında, gönderen tarafta Node.js'in 20 dışındaki sürümleri
- İki ayrı bilgisayar arasında Windows Server
- Uzak bilgisayarda oturum kabuğu olarak PowerShell 7
- Çalışan bir kodlama ajanında `--hook`
- SSH agent'a yüklenmiş bir anahtar ve özel depolar için deploy key kurulumu

## Arkasındaki iç araç

`runthere`, bir iç aracın herkese açık sürümüdür. O araç 19-27 Aralık 2026 arasında yazarın kendi bilgisayarlarında yaklaşık 7.600 komut çalıştırdı. Aynı program değildir: adları ve bazı bölümleri farklıdır. Bu yüzden bu sayı `runthere` hakkında kesin bir şey söylemez.
