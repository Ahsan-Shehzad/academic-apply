# Local release files

| Version | Purpose | Installer |
| --- | --- | --- |
| 1.9.8 | Current release | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.8/AcademicApply-Setup-1.9.8.exe) |
| 1.9.7 | Previous release | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.7/AcademicApply-Setup-1.9.7.exe) |
| 1.9.6 | Earlier release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.6/AcademicApply-Setup-1.9.6.exe) |
| 1.9.5 | Archived release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.5/AcademicApply-Setup-1.9.5.exe) |
| 1.9.4 | Archived release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.4/AcademicApply-Setup-1.9.4.exe) |
| 1.9.3 | Archived release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.3/AcademicApply-Setup-1.9.3.exe) |
| 1.9.2 | Archived release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.2/AcademicApply-Setup-1.9.2.exe) |
| 1.9.0 | Archived release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.9.0/AcademicApply-Setup-1.9.0.exe) |
| 1.8.0 | Archived release for rollback | [Windows x64 setup](https://github.com/Ahsan-Shehzad/academic-apply/releases/download/v1.8.0/AcademicApply-Setup-1.8.0.exe) |

Matching source ZIP archives and installer blockmaps are retained alongside these installers. The 1.9.8 installer and source archive add account-safe AI-assisted LinkedIn Jobs & Hiring Posts discovery (with 2026 SDUI + `geoId` extraction, split-pane synchronization, and persistent safety guardrails), Portal Gate memory, AI listing extraction/multi-posting splitting, and full Discover ordering & database filters (11 sort modes, ascending/descending direction, source/deadline/track/quality filters).

Verify files using [SHA256SUMS.txt](SHA256SUMS.txt):

```powershell
Get-FileHash .\release\AcademicApply-Setup-1.9.8.exe -Algorithm SHA256
```

See [VALIDATION.md](VALIDATION.md) for delivery checks. Installers are unsigned.

Installers, blockmaps and source ZIPs are excluded from Git history and published as [GitHub Release assets](https://github.com/Ahsan-Shehzad/academic-apply/releases). Each release includes a per-version `SHA256SUMS.txt`. A fresh clone contains these instructions and the combined local manifest; download release assets or build the app to obtain an installer.

Rolling back the executable does not roll back workspace data. Preserve a separate workspace backup before opening data with an older release.
