# GeoBridge AI ajanı kurulum rehberi

Bu dosya bir uygulama talimatıdır. GeoBridge'i yetkilendirilen Linux sunucuda bu reponun Docker Compose tanımıyla sıfırdan kur. Komutları sırayla çalıştır ve doğrulama tamamlanana kadar devam et. GeoBridge dosya yükleme ve listeleme için SSH/SFTP kullanır. Mevcut bir GeoServer veri dizini veya kullanıcı tarafından yetkilendirilmiş bir SSH hedefi yeterlidir.

## 1. Hedefi ve girdileri belirle

| Girdi | Karar |
| --- | --- |
| GeoBridge sunucusu | Kullanıcının belirttiği Linux sunucuda `hostname` ve `id` ile doğru oturumu doğrula. İlk SSH bağlantısında host anahtarını güvenilir bir kanaldan doğrula. |
| Kaynak sürümü | Kullanıcının belirttiği Git ref'ini veya `main` dalındaki güncel commit'i kullan. |
| SSH işlemleri | SFTP ve uzaktan komut çalıştırmayı destekleyen SSH adresi, port ve sınırlı yetkili hesap belirle. Uygulamanın SSH sunucusuna kapsayıcı içinden ulaşabildiğini doğrula. |
| Veri dizini | GeoServer veri dizininin SSH sunucusunda görünen mutlak yolunu edin. Varsayılan hedef bu yolun altındaki `uploads` dizinidir. |
| Web erişimi | Varsayılan adres localhost ve `2326` portudur. Ağdan erişim istendiyse HTTPS alan adı, TLS yapılandırması ve erişim sınırlarını doğrula. |

İki fiziksel sunucu kullanılırsa tarayıcı dosyayı önce GeoBridge'e gönderir ve GeoBridge veriyi SFTP'ye aktarır. Dosya trafiği tek sunucuda kalacaksa GeoBridge ile HTTPS girişini GeoServer'ın bulunduğu sunucuya kur. Aynı sunucuda kurulumda da SSH hedefi kapsayıcıdan erişilebilir olmalıdır.

Hedef veya yetki eksikse yalnızca eksik bilgiyi iste. Mevcut bir GeoBridge kurulumu veya dolu port varsa, bu işlem için boş bir dizin ve port seç. Bu kurulum mevcut bir kurulumun yerini alacaksa bunu kullanıcıyla ayrıca doğrula. Başka bir kuruluma ait dosya, DNS veya konteynerlere işlem yapma.

## 2. Docker ve SSH hedefini hazırla

1. `cat /etc/os-release`, `df -h`, `docker info` ve `docker compose version` ile hostu kontrol et. Docker ve Compose eksikse dağıtımın resmi paket kurulum adımlarını uygula. [Docker Engine](https://docs.docker.com/engine/install/) · [Docker Compose](https://docs.docker.com/compose/install/)
2. SFTP adresine güvenilir SSH anahtarıyla bağlan. GeoServer konteyner içindeyse ilgili sunucuda `docker inspect <geoserver-container>` ile veri dizini mount'unun host tarafını bul. Örneğin host kaynağı `/srv/geoserver/data_dir` ise hedef `/srv/geoserver/data_dir/uploads` olur. Veri dizini ve varsa diskin mount edildiğini kontrol et. Büyük dosya için hedef alanda yeterli boşluk olduğunu `df -h` ile doğrula.
3. Yetki verilmişse yalnızca bu kurulum için bir SSH hesabı ve ED25519 anahtar çifti oluştur. Var olan bir hesabı kullanacaksan kullanıcıdan bu hesabın erişimini doğrula. Özel anahtarı GeoBridge sunucusunda depo içindeki Git tarafından yok sayılan `secrets/geobridge_ssh_key` dosyasında `0600` izinle sakla. SSH sunucusuna yalnızca açık anahtarı ekle ve var olan `authorized_keys` satırlarını koru. Hesap SFTP'nin yanı sıra `mkdir`, `stat`, `df`, `ls`, `chmod` ve yayınlama için kullanılan dosya komutlarını çalıştırabilmelidir. Sadece SFTP alt sistemi sunan bir hesap bu sürüm için yeterli değildir.
4. SSH sunucusunda gerekirse `uploads` alt dizinini oluştur. SFTP hesabına üst dizinlerde geçiş izni, yükleme dizininde gerekli yazma ve listeleme erişimi ver. GeoServer çalışma kullanıcısının yeni dosyaları okuyabilmesini sağla. Gerekiyorsa yalnızca ilgili yollara ACL uygula. Var olan verileri taşımadan veya sahipliğini değiştirmeden bu izinleri doğrula. Etkin SELinux için mevcut GeoServer mount'unun etiketini koru.

## 3. GeoBridge'i yapılandır ve başlat

```bash
git clone https://github.com/barisariburnu/geobridge.git
cd geobridge
git rev-parse HEAD
umask 077
if [ ! -e .env ]; then cp .env.example .env; fi
chmod 600 .env
```

Yeni kurulum için `.env` içinde şu değerleri ayarla. Parola ve anahtarları secret store ya da erişimi kısıtlı yerel dosyalar üzerinden sağla. Parola değerlerini çıktı, komut argümanları veya Git'e yazma. Ayar dosyasını shell betiği olarak çalıştırma.

- `GEOSERVER_DATA_DIR` SSH sunucusundaki mutlak veri dizinidir. Compose `/uploads` ekler. Bu hedefi kullanmak için `TARGET_PATH` ayarını boş bırak. `SUDO_ENABLED=false` kullan ve dizine doğrudan yazma izni ver.
- `SSH_HOST`, `SSH_PORT` ve `SSH_USERNAME` doğrulanmış bağlantıyı gösterir. GeoBridge ve SSH aynı Linux hostundaysa `SSH_HOST=host.docker.internal` değerini aşağıdaki `extra_hosts` eşlemesiyle kullanabilir veya kapsayıcıdan erişilebilen host adresini seçebilirsin.
- `AUTH_USERNAME` web kullanıcısıdır. `AUTH_PASSWORD` ve `SESSION_SECRET` için `openssl rand -hex 32` ile iki farklı değer üret ve doğrudan yerel dosyaya yaz. Yerel HTTP testi için `SECURE_COOKIES=false`, HTTPS yayını için `SECURE_COOKIES=true` kullan.
- `UPLOAD_MAX_FILE_SIZE_GB` ve `UPLOAD_ALLOWED_EXTENSIONS` için istenen değerleri seç. İstek gövdesi sınırı multipart istemcilerinde dosyayı, tarayıcıda tek bir 8 MiB parçayı kapsamalıdır.
- `GEOBRIDGE_BIND_ADDRESS=127.0.0.1` ve `GEOBRIDGE_PORT=2326` yerel varsayılanlardır. `ss -ltn` ile portun uygun olduğunu doğrula.

Anahtar kullanıyorsan `.env` içindeki `SSH_PASSWORD` boş kalsın ve aşağıdaki yerel `docker-compose.override.yml` dosyasını oluştur. `extra_hosts` satırlarını yalnızca aynı Linux hostunun SSH servisine bağlanmak için kullan. Başka bir hedefte bu iki satırı çıkar. Yetkilendirilen parola tabanlı SSH akışı için anahtar mount'u yerine `SSH_PASSWORD` kullanılabilir.

```yaml
services:
  geobridge:
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      SSH_PRIVATE_KEY: /run/secrets/geobridge_ssh_key
    secrets:
      - geobridge_ssh_key
secrets:
  geobridge_ssh_key:
    file: ./secrets/geobridge_ssh_key
```

```bash
docker compose config --quiet
SOURCE_COMMIT="$(git rev-parse HEAD)" docker compose up -d --build --wait --wait-timeout 180
docker compose ps
```

Dockerfile sürümü imaja yazmak için tam Git commit'ini kullanır. GeoBridge'i yeniden derlerken `SOURCE_COMMIT` ver. Sorun halinde `docker compose logs --tail 100 geobridge` ile ilk hatayı belirle. Docker çalışma servisi ve imaj yeniden başlatma ilkesi uygulamayı host açılışında tekrar başlatabilir.

### HTTPS istendiğinde

Yetkilendirilen bir Nginx veya eşdeğer reverse proxy'de bağımsız hostname'in kökünü GeoBridge'e yönlendir. Bu reponun Compose imajı kök URL'de çalışır. Nginx ve GeoBridge aynı hostta ise upstream için `127.0.0.1:<GEOBRIDGE_PORT>` kullan. Kapsayıcı proxy kullanıyorsan yalnızca ilgili ağı bağla ve proxy'den erişilebilen servis adını kullan. Proxy'de `Host` ve `X-Forwarded-Proto` başlıklarını ilet, istek gövdesi tamponlamasını kapat ve tarayıcının bir parçasını alabilecek `client_max_body_size` ve zaman aşımı ayarla. Tek istekte multipart yüklemeler için sınır ayrıca dosya boyutuna uygun olmalı. Geçerli TLS sertifikası ve doğru CA zinciri olmadan HTTPS tamamlandı olarak raporlama. DNS ve güvenlik duvarında yalnızca yetki verilmiş değişiklikleri yap.

## 4. Yüklemeyi uçtan uca doğrula

1. `docker compose ps` ve `docker compose port geobridge 3000` ile servisi doğrula. `GET /api` ve `GET /api/upload` istekleri seçilen URL'ye başarılı olmalı. HTTPS kurulumu istendiyse testi o adreste ve TLS doğrulaması açıkken yap.
2. Aşağıdaki testi kurulum dizininden çalıştır. `GEOBRIDGE_TEST_URL` değişkenini karşılık gelen yerel veya HTTPS adresine ayarla. Test, burada üretilen rastgele isimli küçük bir GeoJSON kullanır. Format izinli değilse izinli bir sentetik örnekle aynı API çağrılarını yap.

   ```bash
   python3 - <<'PY'
   import hashlib
   import http.cookiejar
   import json
   import os
   from pathlib import Path
   import secrets
   import time
   import urllib.request

   settings = {}
   for line in Path(".env").read_text().splitlines():
       if line and not line.lstrip().startswith("#") and "=" in line:
           key, value = line.split("=", 1)
           settings[key] = value.strip().strip("'\"")
   base = os.environ.get("GEOBRIDGE_TEST_URL", "http://127.0.0.1:2326").rstrip("/")
   client = urllib.request.build_opener(
       urllib.request.ProxyHandler({}),
       urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
   )

   def request(path, method="GET", body=None, headers=None):
       headers = dict(headers or {})
       if isinstance(body, dict):
           body = json.dumps(body).encode()
           headers["Content-Type"] = "application/json"
       req = urllib.request.Request(base + path, data=body, headers=headers, method=method)
       with client.open(req, timeout=45) as response:
           return response.status, json.load(response)

   payload = b'{"type":"FeatureCollection","features":[]}\n'
   name = f"geobridge-install-check-{secrets.token_hex(12)}.geojson"
   assert request("/api/auth/login", "POST", {
       "username": settings["AUTH_USERNAME"],
       "password": settings["AUTH_PASSWORD"],
   })[1]["success"]
   status, outcome = request("/api/upload", "PUT", {
       "fileName": name, "size": len(payload), "requestId": secrets.token_hex(16),
   })
   assert status == 201 and outcome["success"]
   upload = {"Upload-Id": outcome["id"]}
   offset = 0
   for part in (payload[:16], payload[16:]):
       status, outcome = request("/api/upload", "PATCH", part, {
           **upload, "Upload-Offset": str(offset), "Content-Type": "application/octet-stream",
       })
       offset += len(part)
       assert status == 200 and outcome["offset"] == offset
   for _ in range(30):
       _, outcome = request("/api/upload", headers=upload)
       if outcome["state"] == "complete":
           break
       assert outcome["state"] != "paused", outcome.get("issue")
       time.sleep(1)
   else:
       raise SystemExit("Test yüklemesi tamamlanmadı.")
   status, outcome = request("/api/files")
   assert status == 200 and outcome["success"]
   assert any(entry["name"] == name and entry["size"] == len(payload) for entry in outcome["files"])
   print(name, hashlib.sha256(payload).hexdigest())
   PY
   ```

3. Testin bastığı dosya adıyla SSH hedefinde `sha256sum` çalıştır. Beklenen özetle eşleştiğini doğrula. GeoServer çalışıyorsa yeni dosyanın kendi çalışma hesabından okunabildiğini de kontrol et. Yalnızca bu test için üretilen ve özeti doğrulanan dosyayı temizle. Başka dosyaları silme.
4. Kurulum dizinini, commit'i, doğrulanan web adresini ve SSH hedefini, yükleme doğrulamasını ve varsa eksik kalan adımı bildir. Parola ve anahtarları rapora ekleme.
