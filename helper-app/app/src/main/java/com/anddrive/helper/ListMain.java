package com.anddrive.helper;

import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.BitmapDrawable;
import android.graphics.drawable.Drawable;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * app_process one-shot entry point.
 *
 * Runs as shell (uid 2000): `CLASSPATH=<base.apk> app_process /system/bin com.anddrive.helper.ListMain`
 * The APK is only a code container — no component is started and no permission
 * is granted to the package. The result is a single JSON line on stdout:
 * `{"apps":[{"packageName","label","iconPng"?}]}` — iconPng appears only in `--icons` mode.
 */
public final class ListMain {

    private static final String SELF_PACKAGE = "com.anddrive.helper";
    private static final int ICON_SIZE_PX = 128;
    private static final int ICON_QUALITY = 80;

    private ListMain() { }

    public static void main(String[] args) {
        try {
            ensureDefaultTypeface();
            Context context = systemContext();
            PackageManager pm = context.getPackageManager();

            // `--icons pkg1,pkg2,...` returns icons for exactly those packages;
            // no args lists every launchable app with labels only.
            if (args.length >= 2 && "--icons".equals(args[0])) {
                System.out.println(iconMode(pm, args[1].split(",")));
                System.out.flush();
                System.exit(0);
            }

            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> activities = pm.queryIntentActivities(launcher, 0);

            Map<String, JSONObject> unique = new LinkedHashMap<>();
            for (ResolveInfo info : activities) {
                ApplicationInfo appInfo =
                        info.activityInfo != null ? info.activityInfo.applicationInfo : null;
                // 不按 FLAG_SYSTEM 过滤：HyperOS 的「设置」带 SYSTEM 位，日历/计算器因为被更新过
                // 反而不带 —— 按这个位筛会让列表看起来随机缺项，且每次 OTA 都可能变。
                // 凡 LAUNCHER 拉得起的都列（含系统应用）。
                if (appInfo == null) continue;
                String pkg = appInfo.packageName;
                // Guard against the helper ever listing itself.
                if (SELF_PACKAGE.equals(pkg) || unique.containsKey(pkg)) continue;

                JSONObject obj = new JSONObject();
                obj.put("packageName", pkg);
                obj.put("label", safeLabel(pm, info, pkg));
                // 系统应用照样列出来，但带上标志：卸载 / 清除数据 对它们本来就会失败，
                // 让桌面端把这两项禁掉，而不是让用户点了才知道。
                obj.put("system", (appInfo.flags & ApplicationInfo.FLAG_SYSTEM) != 0);
                unique.put(pkg, obj);
            }

            JSONArray apps = new JSONArray(unique.values());
            JSONObject result = new JSONObject();
            result.put("apps", apps);
            System.out.println(result);
            System.out.flush();
            System.exit(0);
        } catch (Throwable t) {
            t.printStackTrace();
            System.err.flush();
            System.exit(1);
        }
    }

    /**
     * app_process 里没有 Zygote 预加载的字体映射：Android 17 / HyperOS 上 MIUI 的
     * SymbolDrawable（主题图标）画字时会走 Paint.getTextBounds → MinikinUtils::getBounds，
     * 此时 native `gDefaultTypeface == nullptr` 直接 assert abort（整批图标全挂）。
     * 在加载任何图标前用反射调一次隐藏的 `Typeface.loadPreinstalledSystemFontMap()`
     * 把系统字体映射建起来；旧系统没有这个方法 / 调用失败就跳过（它们本来能画）。
     */
    private static void ensureDefaultTypeface() {
        try {
            Class<?> typeface = Class.forName("android.graphics.Typeface");
            typeface.getMethod("loadPreinstalledSystemFontMap").invoke(null);
        } catch (Throwable ignored) {
            // 旧系统静态初始化已带字体映射，或缺这个隐藏 API：不影响图标加载。
        }
    }

    /**
     * A system Context for shell (uid 2000) code with no running ActivityThread.
     * {@code ActivityThread.systemMain()} builds a Handler in its constructor,
     * which needs a main Looper or it throws
     * "Can't create handler inside thread ... that has not called Looper.prepare()".
     */
    private static Context systemContext() throws Exception {
        Class<?> atClass = Class.forName("android.app.ActivityThread");
        try {
            if (Looper.myLooper() == null) Looper.prepareMainLooper();
            Object at = atClass.getDeclaredMethod("systemMain").invoke(null);
            return (Context) atClass.getMethod("getSystemContext").invoke(at);
        } catch (Throwable primary) {
            // Some builds abort inside systemMain(); fall back to an already
            // running ActivityThread when one exists.
            Object current = atClass.getMethod("currentActivityThread").invoke(null);
            if (current != null) {
                return (Context) atClass.getMethod("getSystemContext").invoke(current);
            }
            throw primary;
        }
    }

    private static String safeLabel(PackageManager pm, ResolveInfo info, String fallback) {
        try {
            CharSequence label = info.loadLabel(pm);
            if (label != null && label.length() > 0) return label.toString();
        } catch (Throwable ignored) { }
        return fallback;
    }

    /** Icons (base64 PNG) for the requested packages; failures yield no entry. */
    private static JSONObject iconMode(PackageManager pm, String[] packages) throws Exception {
        JSONArray apps = new JSONArray();
        for (String pkg : packages) {
            if (pkg == null || pkg.isEmpty()) continue;
            try {
                ApplicationInfo info = pm.getApplicationInfo(pkg, 0);
                JSONObject obj = new JSONObject();
                obj.put("packageName", pkg);
                String iconBase64 = safeIconBase64(info.loadIcon(pm));
                if (iconBase64 != null) obj.put("iconPng", iconBase64);
                apps.put(obj);
            } catch (Throwable ignored) {
                // Unknown/removed package: skip silently.
            }
        }
        return new JSONObject().put("apps", apps);
    }

    /** @return base64 PNG of the icon scaled to {@code ICON_SIZE_PX}, or null on failure. */
    private static String safeIconBase64(Drawable drawable) {
        try {
            Bitmap bitmap = toSquareBitmap(drawable, ICON_SIZE_PX);
            ByteArrayOutputStream png = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.PNG, ICON_QUALITY, png);
            byte[] data = png.toByteArray();
            bitmap.recycle();
            return android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP);
        } catch (Throwable ignored) {
            return null;
        }
    }

    /**
     * Render any drawable into a square bitmap. Recycles the source when it is
     * a bitmap that had to be rescaled onto a fresh one.
     */
    private static Bitmap toSquareBitmap(Drawable d, int sizePx) {
        if (!(d instanceof BitmapDrawable)) {
            int w = Math.max(d.getIntrinsicWidth(), sizePx);
            int h = Math.max(d.getIntrinsicHeight(), sizePx);
            Bitmap b = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            Canvas c = new Canvas(b);
            d.setBounds(0, 0, w, h);
            d.draw(c);
            return square(b, sizePx);
        }
        Bitmap source = ((BitmapDrawable) d).getBitmap();
        Bitmap result = square(source, sizePx);
        if (result != source) source.recycle();
        return result;
    }

    private static Bitmap square(Bitmap source, int sizePx) {
        int w = source.getWidth(), h = source.getHeight();
        if (w <= 0 || h <= 0) return source;
        // 始终缩放到 sizePx×sizePx，否则大图标（如 2048×2048）会原样输出，
        // 单批 JSON 体积暴涨导致输出被截断。
        if (w == sizePx && h == sizePx) return source;
        return Bitmap.createScaledBitmap(source, sizePx, sizePx, true);
    }
}
