package com.sboxmarket.config

import org.springframework.core.env.Environment

/**
 * Settings that would empty or spoil a real PostgreSQL database.
 *
 * The free demo runs on a database in memory, with Hibernate told to create the
 * tables at every start. With only the address changed to PostgreSQL that
 * setting still held: every start emptied the database, and the site looked
 * fine because the demo stock was filled in again. ProdConfigValidator asks
 * before anything opens the database, on the demo and on the real site.
 */
class DatabaseKeeper {

    static List<String> violations(Environment env) {
        List<String> v = []
        if (!read(env, 'spring.datasource.url')?.startsWith('jdbc:postgresql:')) return v

        String driver = read(env, 'spring.datasource.driver-class-name')
        if (driver && driver != 'org.postgresql.Driver') {
            v << ("the database is PostgreSQL but the driver setting says ${driver}: " +
                'delete SPRING_DATASOURCE_DRIVERCLASSNAME and SPRING_DATASOURCE_DRIVER').toString()
        }
        String ddl = read(env, 'spring.jpa.hibernate.ddl-auto')?.toLowerCase(Locale.ROOT)
        if (ddl && !(ddl in ['validate', 'none'])) {
            v << ("SPRING_JPA_HIBERNATE_DDLAUTO is '${ddl}'" + (ddl.startsWith('create') ?
                ', which empties the database at every start' : '') + ': delete that setting').toString()
        }
        if (read(env, 'spring.flyway.enabled')?.toLowerCase(Locale.ROOT) in ProdConfigValidator.FALSE_WORDS) {
            v << 'SPRING_FLYWAY_ENABLED is off, so the tables are never made or updated: delete that setting'
        }
        v
    }

    /** The address as a database host shows it, user and password first. The
     *  driver cannot read that, and the log printed it with the password.
     *  ProdConfigValidator has its own words for this on the real site. */
    static String addressFault(Environment env) {
        String url = read(env, 'spring.datasource.url')
        boolean bare = url ==~ /(?s)postgres(ql)?:.*/
        boolean login = url ==~ /(?s)jdbc:postgresql:\/\/[^\/?]*@.*/
        !(bare || login) ? null :
            'SPRING_DATASOURCE_URL must be jdbc:postgresql://host:5432/name: put jdbc:postgresql:// in front, and ' +
            'move the user and password to SPRING_DATASOURCE_USERNAME and SPRING_DATASOURCE_PASSWORD ' +
            '(the value is not shown because it holds a password)'
    }

    private static String read(Environment env, String name) {
        try { return env.getProperty(name)?.trim() } catch (IllegalArgumentException ignored) { return null }
    }
}
