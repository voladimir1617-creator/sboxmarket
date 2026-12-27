package com.sboxmarket.service.security

import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.repository.SteamUserRepository
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.stereotype.Component
import org.springframework.web.context.request.RequestAttributes
import org.springframework.web.context.request.RequestContextHolder

/**
 * Narrow admin-role check. Separated from AdminService so that cross-cutting
 * code paths (e.g. TradeService dispute flow) can depend on the minimal
 * interface they actually need instead of the full admin facade. Clean ISP
 * — a client that only needs to know "is this user an admin?" shouldn't
 * depend on the methods that ban users or process withdrawals.
 */
@Component
class AdminAuthorization {

    @Autowired SteamUserRepository steamUserRepository

    void requireAdmin(Long userId) {
        // Null guard mirrors `isAdmin` — a `null` userId reaching this
        // method (e.g. an unauthenticated controller path) used to fall
        // into Spring Data's `findById(null)`, which throws an
        // `IllegalArgumentException` and surfaces as an opaque 500 instead
        // of the friendly 403 the controller layer maps `ForbiddenException`
        // onto. Reject up-front so the auth failure mode is consistent
        // regardless of whether the caller went through `isAdmin` first.
        if (userId == null) {
            throw new ForbiddenException("Admin privileges required")
        }
        // Staff powers never ride an API key. ApiKeyAuthFilter already keeps
        // keys off /api/admin and /api/csr, but shared routes (trade cancel,
        // trade chat, hidden listings) have admin branches of their own; a
        // leaked admin key must not reach them.
        if (viaApiKey()) {
            throw new ForbiddenException("Admin privileges required")
        }
        def user = steamUserRepository.findById(userId)
                .orElseThrow { new ForbiddenException("Unknown user") }
        if (user.role != 'ADMIN') {
            throw new ForbiddenException("Admin privileges required")
        }
        // Account deletion can mark an ADMIN row banned without dropping
        // the role; a banned account never keeps staff powers.
        if (Boolean.TRUE.equals(user.banned)) {
            throw new ForbiddenException("Admin privileges required")
        }
    }

    boolean isAdmin(Long userId) {
        if (userId == null) return false
        if (viaApiKey()) return false
        def user = steamUserRepository.findById(userId).orElse(null)
        user?.role == 'ADMIN' && !Boolean.TRUE.equals(user?.banned)
    }

    /** Admins and support staff, for read-only views; the same limits as {@link #isAdmin}. */
    boolean isStaff(Long userId) {
        if (userId == null || viaApiKey()) return false
        def user = steamUserRepository.findById(userId).orElse(null)
        user?.role in ['ADMIN', 'CSR'] && !Boolean.TRUE.equals(user?.banned)
    }

    /** True when the current request was authenticated by an API key. */
    static boolean viaApiKey() {
        def attrs = RequestContextHolder.getRequestAttributes()
        attrs != null && Boolean.TRUE.equals(
            attrs.getAttribute('sbox.apiAuth', RequestAttributes.SCOPE_REQUEST))
    }
}
