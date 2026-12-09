; Resolved while this include is read, so the script can be embedded by NSIS
; regardless of whether the build uses a target-specific Cargo directory.
!define TRANSCRIPTION_SETUP_SOURCE "${__FILEDIR__}\transcription-setup.ps1"
!define COHERE_SETUP_SOURCE "${__FILEDIR__}\cohere-setup.py"
!define COHERE_PACKAGES_SOURCE "${__FILEDIR__}\cohere-packages.json"
!define COHERE_WORKER_SOURCE "${__FILEDIR__}\..\..\scripts\cohere-asr-pilot.py"
!define COHERE_PREPARE_SOURCE "${__FILEDIR__}\..\..\scripts\prepare-cohere-directml-encoder.py"
