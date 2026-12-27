package com.sboxmarket.config

import org.springframework.boot.context.properties.source.ConfigurationPropertySources
import org.springframework.core.env.ConfigurableEnvironment
import org.springframework.core.env.MapPropertySource
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.env.SystemEnvironmentPropertySource
import spock.lang.Specification
import spock.lang.Unroll

/** Moving the demo from memory to PostgreSQL with an old setting left behind. */
class DatabaseKeeperSpec extends Specification {

    static final String PG = 'jdbc:postgresql://db.host/skinbox?user=u&password=hush'

    /** The settings as the host gives them, over what application-demo.yml says. */
    private static ConfigurableEnvironment host(Map<String, Object> settings, List<String> profiles = ['demo']) {
        ConfigurableEnvironment env = new StandardEnvironment()
        env.propertySources.replace(
            StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
            new SystemEnvironmentPropertySource(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME, settings))
        env.propertySources.addLast(new MapPropertySource('yml', [
            'spring.datasource.url'              : '${SPRING_DATASOURCE_URL}',
            'spring.datasource.driver-class-name': 'org.postgresql.Driver',
            'spring.jpa.hibernate.ddl-auto'      : 'validate',
            'spring.flyway.enabled'              : 'true'] as Map<String, Object>))
        env.setActiveProfiles(profiles as String[])
        ConfigurationPropertySources.attach(env)
        env
    }

    @Unroll
    def "the demo does not start on PostgreSQL with #setting=#value"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(host([SPRING_DATASOURCE_URL: PG, (setting): value]), null)

        then:
        def e = thrown(IllegalStateException)
        e.message.contains(setting)
        !e.message.contains('hush')

        where:
        setting                            | value
        'SPRING_JPA_HIBERNATE_DDLAUTO'     | 'create'
        'SPRING_JPA_HIBERNATE_DDLAUTO'     | 'create-drop'
        'SPRING_JPA_HIBERNATE_DDLAUTO'     | 'update'
        'SPRING_FLYWAY_ENABLED'            | 'false'
        'SPRING_DATASOURCE_DRIVERCLASSNAME' | 'org.h2.Driver'
    }

    @Unroll
    def "an address copied as the host shows it is explained without its password (#start)"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(host([SPRING_DATASOURCE_URL: start + 'u:hush@db.host/skinbox']), null)

        then:
        def e = thrown(IllegalStateException)
        e.message.contains('SPRING_DATASOURCE_URL must be jdbc:postgresql://host:5432/name')
        !e.message.contains('hush')

        where:
        start << ['postgres://', 'postgresql://', 'jdbc:postgresql://']
    }

    def "only the address, or the address with the right values, starts"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(host([SPRING_DATASOURCE_URL: PG] + extra), null)

        then:
        noExceptionThrown()

        where:
        extra << [[:],
                  [SPRING_JPA_HIBERNATE_DDLAUTO: 'validate', SPRING_FLYWAY_ENABLED: 'true',
                   SPRING_DATASOURCE_DRIVERCLASSNAME: 'org.postgresql.Driver']]
    }

    def "the demo in memory keeps its own settings"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(host([
            SPRING_DATASOURCE_URL       : 'jdbc:h2:mem:skinbox', SPRING_DATASOURCE_DRIVERCLASSNAME: 'org.h2.Driver',
            SPRING_JPA_HIBERNATE_DDLAUTO: 'create', SPRING_FLYWAY_ENABLED: 'false']), null)

        then:
        noExceptionThrown()
    }

    def "the real site refuses it too"() {
        expect:
        new ProdConfigValidator(environment: host([SPRING_DATASOURCE_URL: PG, SPRING_JPA_HIBERNATE_DDLAUTO: 'create'], ['prod']))
            .findViolations().any { it.contains('empties the database at every start') }
    }
}
