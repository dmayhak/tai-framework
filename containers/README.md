# Container definitions for TAI's unattended service

These files say what is installed in the images the service runs a step in. They never say what a step is granted: the
service passes each step only the variables and mounts it needs, from its own config on the machine.

* `base.Containerfile`: git, Node and Claude Code, the base digest and the Claude Code version pinned.
* `review.Containerfile`: the review step's image, built on the base.

The service builds them only from the default branch, tagged with a hash of these files, so a change reaches a run only
after a person has merged it. Making DEV-YOLO refuse to merge a PR that touches this folder is TAI-871; until then a person reviews such a PR with care.

The TAI install is mounted read-only into a step, with its top-level `.env*` files covered by empty ones. Anything else secret inside the install would be readable by the step, so the install must hold none.

This line is a second throwaway change for the live check of the review container (TAI-870). It is not to be merged.
