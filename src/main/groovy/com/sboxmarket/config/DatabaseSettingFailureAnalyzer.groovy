package com.sboxmarket.config

import org.springframework.boot.diagnostics.AbstractFailureAnalyzer
import org.springframework.boot.diagnostics.FailureAnalysis

import java.sql.SQLException

/**
 * Says which database setting is wrong when the site cannot open its database.
 * Without it the log ends in a page of bean errors that names none of them.
 */
class DatabaseSettingFailureAnalyzer extends AbstractFailureAnalyzer<SQLException> {

    @Override
    protected FailureAnalysis analyze(Throwable rootFailure, SQLException cause) {
        String advice = adviceFor(cause.SQLState)
        advice == null ? null : new FailureAnalysis('The site did not start: ' + (cause.message ?: 'the database refused the connection'), advice, cause)
    }

    /** Null for any database error that is not about reaching or entering it. */
    static String adviceFor(String sqlState) {
        if (sqlState == null) return null
        if (sqlState.startsWith('28')) return 'Check SPRING_DATASOURCE_USERNAME and SPRING_DATASOURCE_PASSWORD (DB_PASSWORD with docker compose).'
        if (sqlState == '3D000') return 'Check the database name at the end of SPRING_DATASOURCE_URL, or create that database.'
        if (sqlState.startsWith('08')) return 'Check the host and port in SPRING_DATASOURCE_URL (jdbc:postgresql://host:5432/name), and that the database is running and lets this server in.'
        null
    }
}
