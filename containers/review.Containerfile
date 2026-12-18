# The review step's image (TAI-869): the base, with no toolchain layer, since a review reads code and runs no project build.
ARG BASE
FROM ${BASE}
LABEL tai.image="review"
