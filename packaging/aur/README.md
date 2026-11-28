# Arch Linux packaging

Choose the stable or nightly PKGBUILD for the AppImage you built locally. Set
`pkgver` to the matching version. Place the architecture-specific AppImages
listed in the PKGBUILD beside it, along with `LICENSE` and `THIRD-PARTY-NOTICES.txt`
from the repository root. On Arch Linux,
run `updpkgsums` to record your artifact checksums, then `makepkg -s`.
