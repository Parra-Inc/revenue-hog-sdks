require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "RevenueHogReactNative"
  s.version      = package["version"]
  s.summary      = "App Attest primitives for the RevenueHog React Native SDK."
  s.homepage     = package["repository"]["url"]
  s.license      = package["license"]
  s.authors      = package["author"]
  s.platforms    = { :ios => defined?(min_ios_version_supported) ? min_ios_version_supported : "13.4" }
  s.source       = { :git => "#{package["repository"]["url"]}.git", :tag => s.version.to_s }
  s.source_files = "ios/**/*.{h,mm,swift}"
  s.resource_bundles = { "RevenueHogReactNative_privacy" => ["ios/PrivacyInfo.xcprivacy"] }
  s.swift_version = "5.0"
  # The Objective-C++ module calls into the Swift file through the generated header.
  s.pod_target_xcconfig = { "DEFINES_MODULE" => "YES" }

  # React Native 0.71+ wires up the right dependencies for either architecture.
  if defined?(install_modules_dependencies)
    install_modules_dependencies(s)
  else
    s.dependency "React-Core"
  end
end
