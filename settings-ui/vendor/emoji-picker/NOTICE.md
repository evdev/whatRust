This directory contains emoji-picker-element 1.30.2 and emoji-picker-element-data
1.9.0, by Nolan Lawson and contributors, under the Apache License 2.0. The
licenses are in LICENSE and DATA-LICENSE. Source: https://github.com/nolanlawson/emoji-picker-element
and https://github.com/nolanlawson/emoji-picker-element-data.

The picker stylesheet is served as a local file, and dynamic CSS properties are
set individually to work with whatRust's content security policy. The database
loads bundled, versioned data files directly instead of checking a remote URL
for updates. Update the version in each bundled data filename when replacing
the data so the cached index is refreshed. Favorites are refreshed after a
selection and whenever the picker opens, including across popup windows.
