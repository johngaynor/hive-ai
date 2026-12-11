# Where these schemas come from

The `*.schema.json` files here are the JSON Schema 2020-12 documents of the
Open Factory Spec v0.1, copied byte for byte from
[warpdotdev/open-factory-spec](https://github.com/warpdotdev/open-factory-spec),
under `schemas/`, at commit `a2e08ab586c0c962b19a74cec89781c8bd6f88fa`.

They are Warp's, not hive's. Never edit them: hive validates against them as
they are written. To move to a newer version of the spec, copy the newer files
in whole, and change the commit above.
