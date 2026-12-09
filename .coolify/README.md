# Coolify Üzerinden Otomatik Yayın

Bu tanım, GitHub `main` değişikliklerini Coolify üzerinde derlemek için hazırlanmıştır.

- Build Pack: Docker Compose
- Base Directory: `/`
- Compose Location: `/.coolify/compose.yaml`
- Raw Compose: açık
- Build komutu: `.coolify/build.sh`
- Başlangıç komutu: Coolify’ın ürettiği Compose dosyası ile aynı proje adında `up -d --no-build --pull never`.
- Otomatik yayın: GitHub push webhook’u; yalnız `main` branch’i.

Kaynak kod image içine alınır. Kalıcı veri ve yükleme alanları bağımsız volume veya host dizinlerinde tutulur; uygulama kaynak dizini image üzerine bind edilmez. Mevcut volume adları ve host yolları Coolify ortam değişkenlerinden sağlanmalıdır. External kaynaklar deploy öncesinde mevcut olmalıdır.

Sırlar yalnız Coolify’da, runtime kapsamıyla saklanır; Compose çıktısı veya `.env` içeriği loglara yazılmamalıdır. Veritabanı şeması değişiklikleri ayrıca incelenmelidir. Eski image ve veri yedekleri doğrulanmadan temizlenmemelidir.

Production GlitchTip kurulumu ve sentetik kontrol: [MONITORING.md](MONITORING.md).

## Yükleme hedefi

Çalışma ortamında `GEOSERVER_DATA_DIR` değişkenine SSH sunucusundaki gerçek GeoServer veri dizinini girin. GeoServer konteyner kullanıyorsa veri dizini eşlemesinin ana sunucu tarafındaki yolunu kullanın. Örneğin `/srv/geoserver/data_dir` değeri `/srv/geoserver/data_dir/uploads` hedefini oluşturur.

`TARGET_PATH` ve eski `CBS_GEOBRIDGE_UPLOADER_TARGET_PATH` ayarları açıkça verilirse varsayılan hedefi geçersiz kılar. Veri dizininden türetilen hedefi kullanmak için iki ayarı da boş bırakın. SFTP hesabına yalnızca gereken erişimi, GeoServer çalışma hesabına da yeni dosyalar için okuma iznini yerel sunucuda verin.

## Büyük dosya yüklemeleri

Üretim ortam değişkenlerinde dosya başına 200 GB için `CBS_GEOBRIDGE_UPLOADER_UPLOAD_MAX_FILE_SIZE_GB=200` girin. Node sunucusuna 48 saatlik istek süresi tanımak için `CBS_GEOBRIDGE_UPLOADER_UPLOAD_REQUEST_TIMEOUT_SECONDS=172800` girin ve uygulamayı yeniden dağıtın.

Tarayıcı, Cloudflare üzerinden büyük dosyaları 8 MiB’a kadar olan parçalara böler. Traefik’in istek gövdesi okuma süresi, her parçanın aktarılmasına yetecek kadar uzun olmalıdır. Tek istekte multipart yükleme yapan API istemcilerinde hem Cloudflare dosya sınırı hem Traefik zaman aşımı geçerlidir.

Hedef dizinde yükleme için boş alan gerekir. Sudo ile farklı bir dosya sisteminden taşıma yapılıyorsa geçici ve hedef dosya sistemlerinin her birinde dosya boyutu kadar boş alan gerekir. Dağıtımdan sonra `GET /api/upload` yanıtında `maxFileSizeGb: 200` ve `chunkSizeBytes: 8388608` değerlerini doğrulayın.
