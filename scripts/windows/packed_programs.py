"""Finds the libraries that a program needs and that a user's PC may not have."""
import os
import re

# Microsoft's runtime. Many PCs have it in the Windows folder, but only because
# another program installed it.
_ADDED_LATER = re.compile(r"(msvcp|vcruntime|vcomp|concrt|mfc|vccorlib)\d+.*\.dll")


def imported_libraries(program: str) -> list:
    import pefile  # comes with PyInstaller on Windows
    with pefile.PE(program, fast_load=True) as pe:
        pe.parse_data_directories([
            pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"],
            pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT"],
        ])
        entries = getattr(pe, "DIRECTORY_ENTRY_IMPORT", []) + getattr(pe, "DIRECTORY_ENTRY_DELAY_IMPORT", [])
        return [entry.dll.decode() for entry in entries]


def is_part_of_windows(library: str) -> bool:
    name = library.lower()
    if name.startswith(("api-ms-win-", "ext-ms-")):
        return True
    system = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32")
    return not _ADDED_LATER.fullmatch(name) and os.path.isfile(os.path.join(system, name))


def missing_libraries(program: str, packed_beside=()) -> list:
    """The libraries of the program that are neither part of Windows nor packed beside it."""
    packed = {name.lower() for name in packed_beside}
    return sorted(name for name in imported_libraries(program)
                  if name.lower() not in packed and not is_part_of_windows(name))
