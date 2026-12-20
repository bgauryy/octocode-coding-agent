/** Leading OSC 133 prompt, command and output marks of a row (BEL or ST terminated). */
export const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
