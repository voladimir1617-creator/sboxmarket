package com.sboxmarket.config

import com.fasterxml.jackson.core.JsonGenerator
import com.fasterxml.jackson.databind.JsonSerializer
import com.fasterxml.jackson.databind.SerializerProvider
import org.springframework.boot.jackson.JsonComponent

/**
 * Writes an interpolated Groovy string as plain text. Without it a
 * {@code "Price moved from ${a}"} put straight into a response map went out as
 * an object with values, strings and bytes instead of the sentence.
 */
@JsonComponent
class GStringJsonSerializer extends JsonSerializer<GString> {

    @Override
    void serialize(GString value, JsonGenerator gen, SerializerProvider serializers) throws IOException {
        gen.writeString(value.toString())
    }

    @Override
    Class<GString> handledType() { GString }
}
