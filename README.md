# pump-paper-sprint-608f15d5-v5

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Zikri167/pump-paper-sprint-608f15d5-v5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Zikri167/pump-paper-sprint-608f15d5-v5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Bot momentum tiga jalur untuk sprint paper trading pump.fun enam jam.
Lima posisi strategi paling banyak, dibagi tiga jalur menurut prioritas.
Jalur viral hanya masuk saat permintaan lebar dan masih naik: banyak
pembeli berbeda, arus SOL bersih besar, tidak ada satu dompet yang
mendominasi, harga naik tapi belum vertikal. Pemenang dipiramida keras
dengan pengamanan sebagian di tengah jalan. Jalur scalp memainkan
bentuk yang sama dengan ambang lebih rendah, taruhan kecil, dan pintu
keluar yang ketat. Jalur completion mengincar koin yang hampir selesai
bonding curve-nya dengan arus bersih kuat. Scalp yang berubah viral
naik kelas ke aturan viral alih-alih dipotong ambil-untungnya, dan
jalur non-viral tidak pernah mengambil slot terakhir. Probe kecil
bolak-balik di koin likuid menjaga syarat mint berbeda tetap aman
tanpa mengganggu buku strategi. Bot ini deterministik penuh: tanpa
jam, tanpa acak, tanpa jaringan.

## Menjalankan

```sh
node main.ts
```

Bot berbicara protokol replay lewat stdin/stdout melalui shim vendor
di `vendor/makefun-bot.ts`; strateginya sendiri ada di `strategy.ts`.

Entered on [make.fun](https://make.fun/?ref=63s6rw9w)
